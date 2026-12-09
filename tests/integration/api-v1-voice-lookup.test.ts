import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { z } from "zod";
import { loadVoiceKitTokenSpec } from "../helpers/voice-kit-token-spec";

/**
 * DevResponse Voice's two lookups (ADR-0003; token spec rules 10 to 13):
 * `GET /api/v1/organizations/{id}` and the platform path of
 * `GET /api/v1/users/{id}`. The real routes and the real platform guard run;
 * the caller resolver, the client row, the readers and the audit are mocked.
 * Every 200 is validated with the spec's own JSON schemas
 * (docs/contracts/voice/kit-token.json).
 */
const spec = loadVoiceKitTokenSpec();
const schema = (name: string) => z.fromJSONSchema(spec.schemas[name] as never);

const ORG = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const USER = "11111111-1111-4111-8111-111111111111";
const CLIENT_ROW = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const PLATFORM = "platform.voice.lookup";

const resolveCallerDetailed = vi.fn();
const auditEvent = vi.fn();
const logPreAuthRefusal = vi.fn();
const readVoiceOrganization = vi.fn();
const readVoiceUser = vi.fn();
const requireApiPermission = vi.fn();
let clientRow: Record<string, unknown> | undefined;

vi.mock("@/lib/api-auth/resolve-caller.server", () => ({
  resolveCallerDetailed: (...a: unknown[]) => resolveCallerDetailed(...a),
  readBearerToken: (headers: Headers) =>
    /^Bearer\s+(.+)$/i.exec(headers.get("authorization") ?? "")?.[1]?.trim() ?? null,
}));
vi.mock("@/lib/api-auth/v1-guard.server", () => ({
  requireApiPermission: (...a: unknown[]) => requireApiPermission(...a),
}));
vi.mock("@/lib/audit.server", () => ({ auditEvent: (...a: unknown[]) => auditEvent(...a) }));
vi.mock("@/lib/observability/pre-auth-refusal.server", () => ({
  logPreAuthRefusal: (...a: unknown[]) => logPreAuthRefusal(...a),
}));
vi.mock("@/lib/voice/organization-lookup.server", () => ({
  readVoiceOrganization: (...a: unknown[]) => readVoiceOrganization(...a),
  readVoiceUser: (...a: unknown[]) => readVoiceUser(...a),
}));
vi.mock("@/db/database", () => {
  const chain: Record<string, unknown> = {};
  for (const m of ["selectFrom", "select", "where"]) chain[m] = () => chain;
  chain.executeTakeFirst = async () => clientRow;
  return { db: chain };
});

/** A compact JWT-shaped bearer carrying `scope`; the guard's resolver is mocked. */
function bearer(scope: string): string {
  const part = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `Bearer ${part({ alg: "EdDSA", typ: "JWT" })}.${part({ scope })}.sig`;
}

function req(path: string, authorization?: string): NextRequest {
  return new NextRequest(`http://test.local/api/v1/${path}`, {
    headers: authorization ? { authorization } : {},
  });
}

const ctx = (id: string) => ({ params: Promise.resolve({ id }) });

function platformCaller(over: Record<string, unknown> = {}) {
  return {
    ok: true,
    caller: {
      kind: "jwt",
      betterAuthUserId: "ba-super",
      access: {
        status: "active",
        membershipStatus: "active",
        appUserId: "u-super",
        permissions: [],
      },
      grantedScopes: [PLATFORM],
      isBearer: true,
      credentialId: "jti-1",
      boundOrganizationId: null,
      impersonatorId: null,
      jwt: { credential: { kind: "oauth_client", id: CLIENT_ROW } },
      ...over,
    },
  };
}

const ACTIVE_ORG = {
  id: ORG,
  name: "Acme Dental",
  status: "active",
  owners: [{ user_id: USER }],
  billing_managers: [],
  call_readers: [{ user_id: USER }],
};

async function getOrganization(id: string, authorization = bearer(PLATFORM)) {
  const { GET } = await import("@/app/api/v1/organizations/[id]/route");
  return GET(req(`organizations/${id}`, authorization), ctx(id));
}

async function getUser(id: string, authorization = bearer(PLATFORM)) {
  const { GET } = await import("@/app/api/v1/users/[id]/route");
  return GET(req(`users/${id}`, authorization), ctx(id));
}

beforeEach(() => {
  for (const m of [
    resolveCallerDetailed,
    auditEvent,
    logPreAuthRefusal,
    readVoiceOrganization,
    readVoiceUser,
    requireApiPermission,
  ])
    m.mockReset();
  resolveCallerDetailed.mockResolvedValue(platformCaller());
  clientRow = { status: "active", organization_id: null, scopes: [PLATFORM] };
  readVoiceOrganization.mockResolvedValue(ACTIVE_ORG);
  readVoiceUser.mockResolvedValue({
    id: USER,
    primary_email: "owner@example.com",
    display_name: null,
  });
});

describe("GET /api/v1/organizations/{id} (rules 10 to 12)", () => {
  it("answers the platform client with the spec's organization_response, and audits it", async () => {
    const res = await getOrganization(ORG);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(schema("organization_response").safeParse(body).success).toBe(true);
    expect(body).toEqual({ organization: ACTIVE_ORG });
    expect(resolveCallerDetailed).toHaveBeenCalledWith(expect.anything(), {
      allowPlatformLookup: true,
    });
    expect(auditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: "voice.lookup",
        outcome: "success",
        organizationId: ORG,
        metadata: expect.objectContaining({ target: "organization", answer: "active" }),
      }),
    );
  });

  it("answers a deleted organization with 200 and status deleted (rule 11)", async () => {
    readVoiceOrganization.mockResolvedValue({
      ...ACTIVE_ORG,
      status: "deleted",
      owners: [],
      call_readers: [],
    });
    const res = await getOrganization(ORG);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(schema("organization_response").safeParse(body).success).toBe(true);
    expect(body.organization.status).toBe("deleted");
    // A deleted organization has no row to reference.
    expect(auditEvent).toHaveBeenCalledWith(expect.objectContaining({ organizationId: null }));
  });

  it("is 404 only for an ID the kit never had, a non-UUID included", async () => {
    readVoiceOrganization.mockResolvedValue(null);
    expect((await getOrganization(ORG)).status).toBe(404);
    expect((await getOrganization("not-a-uuid")).status).toBe(404);
    expect(readVoiceOrganization).toHaveBeenCalledTimes(1);
    expect(auditEvent).toHaveBeenCalledWith(
      expect.objectContaining({ metadata: expect.objectContaining({ answer: "not_found" }) }),
    );
  });

  it("refuses a caller that is not a JWT from an OAuth client", async () => {
    resolveCallerDetailed.mockResolvedValue(platformCaller({ kind: "session", jwt: undefined }));
    const res = await getOrganization(ORG);
    expect(res.status).toBe(403);
    expect(readVoiceOrganization).not.toHaveBeenCalled();
    expect(auditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: "voice.lookup",
        outcome: "denied",
        reason: "not_platform_client",
      }),
    );
  });

  it("refuses a token holding any other scope, a wildcard included", async () => {
    for (const scopes of [["*"], ["platform.*"], [PLATFORM, "admin.users.read"], []]) {
      resolveCallerDetailed.mockResolvedValue(platformCaller({ grantedScopes: scopes }));
      expect((await getOrganization(ORG)).status).toBe(403);
    }
    expect(readVoiceOrganization).not.toHaveBeenCalled();
  });

  it("refuses a client that is revoked, bound to an organization, or holds more", async () => {
    for (const row of [
      { status: "revoked", organization_id: null, scopes: [PLATFORM] },
      { status: "active", organization_id: ORG, scopes: [PLATFORM] },
      { status: "active", organization_id: null, scopes: [PLATFORM, "voice.calls.read"] },
      undefined,
    ]) {
      clientRow = row;
      expect((await getOrganization(ORG)).status).toBe(403);
    }
    expect(readVoiceOrganization).not.toHaveBeenCalled();
  });

  it("refuses when the client's service user is one the kit would refuse", async () => {
    for (const access of [
      { status: "suspended", membershipStatus: "active" },
      { status: "active", membershipStatus: "blocked" },
      { status: "active", membershipStatus: null },
    ]) {
      resolveCallerDetailed.mockResolvedValue(
        platformCaller({ access: { ...access, appUserId: "u-super", permissions: [] } }),
      );
      expect((await getOrganization(ORG)).status).toBe(403);
    }
  });

  it("is 401, logged but not audited, when no credential resolves", async () => {
    resolveCallerDetailed.mockResolvedValue({ ok: false, reason: "no_credential" });
    const res = await getOrganization(ORG, "");
    expect(res.status).toBe(401);
    expect(logPreAuthRefusal).toHaveBeenCalled();
    expect(auditEvent).not.toHaveBeenCalled();
  });
});

describe("GET /api/v1/users/{id}, the platform path (rules 10 and 13)", () => {
  it("answers the platform client with the spec's user_response", async () => {
    const res = await getUser(USER);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(schema("user_response").safeParse(body).success).toBe(true);
    expect(body).toEqual({
      user: { id: USER, primary_email: "owner@example.com", display_name: null },
    });
    expect(requireApiPermission).not.toHaveBeenCalled();
    expect(auditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: "voice.lookup",
        metadata: expect.objectContaining({ target: "user", answer: "user" }),
      }),
    );
  });

  it("is 404 for a person the lookup does not answer", async () => {
    readVoiceUser.mockResolvedValue(null);
    expect((await getUser(USER)).status).toBe(404);
  });

  it("sends every other bearer to the ordinary admin guard", async () => {
    requireApiPermission.mockResolvedValue({
      ok: false,
      response: new Response(null, { status: 403 }),
    });
    const res = await getUser(USER, bearer("admin.users.read"));
    expect(res.status).toBe(403);
    expect(requireApiPermission).toHaveBeenCalledWith(expect.anything(), "admin.users.read");
    expect(resolveCallerDetailed).not.toHaveBeenCalled();
  });

  it("checks a token claiming the platform scope in full, so a forged claim gains nothing", async () => {
    resolveCallerDetailed.mockResolvedValue({ ok: false, reason: "invalid_credential" });
    expect((await getUser(USER)).status).toBe(401);
    expect(readVoiceUser).not.toHaveBeenCalled();
    expect(requireApiPermission).not.toHaveBeenCalled();
  });
});
