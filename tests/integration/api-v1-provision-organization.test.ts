import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

/**
 * `PUT /api/v1/organizations/{id}` (ADR-0005): the real route and guard run;
 * the caller resolver, the client row, the writer and the audit are mocked.
 * What the writer does is in tests/db/provisioned-organizations.db.test.ts.
 */
const ORG = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const CLIENT_ROW = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const PROVISION = "platform.organizations.provision";

const resolveCallerDetailed = vi.fn();
const auditEvent = vi.fn();
const provisionOrganization = vi.fn();
const enforceApiRateLimit = vi.fn();
let clientRow: Record<string, unknown> | undefined;

vi.mock("@/lib/api-auth/resolve-caller.server", () => ({
  resolveCallerDetailed: (...a: unknown[]) => resolveCallerDetailed(...a),
}));
vi.mock("@/lib/api-auth/v1-guard.server", () => ({
  enforceApiRateLimit: (...a: unknown[]) => enforceApiRateLimit(...a),
}));
vi.mock("@/lib/audit.server", () => ({ auditEvent: (...a: unknown[]) => auditEvent(...a) }));
vi.mock("@/lib/observability/pre-auth-refusal.server", () => ({ logPreAuthRefusal: vi.fn() }));
vi.mock("@/lib/voice/organization-lookup.server", () => ({ readVoiceOrganization: vi.fn() }));
vi.mock("@/lib/provisioning/organizations.server", () => ({
  provisionOrganization: (...a: unknown[]) => provisionOrganization(...a),
}));
vi.mock("@/db/database", () => {
  const chain: Record<string, unknown> = {};
  for (const m of ["selectFrom", "select", "where"]) chain[m] = () => chain;
  chain.executeTakeFirst = async () => clientRow;
  return { db: chain };
});

function client(over: Record<string, unknown> = {}) {
  return {
    ok: true,
    caller: {
      kind: "jwt",
      betterAuthUserId: "ba-super",
      access: { status: "active", membershipStatus: "active", appUserId: "u", permissions: [] },
      grantedScopes: [PROVISION],
      isBearer: true,
      boundOrganizationId: null,
      impersonatorId: null,
      jwt: { credential: { kind: "oauth_client", id: CLIENT_ROW } },
      ...over,
    },
  };
}

const STATE = {
  version: 3,
  name: "Corner Bakery",
  status: "active",
  members: [{ userId: "ba-owner", role: "admin" }],
};

async function put(body: unknown, id = ORG) {
  const { PUT } = await import("@/app/api/v1/organizations/[id]/route");
  return PUT(
    new NextRequest(`http://test.local/api/v1/organizations/${id}`, {
      method: "PUT",
      headers: { authorization: "Bearer a.b.c", "content-type": "application/json" },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
    { params: Promise.resolve({ id }) },
  );
}

beforeEach(() => {
  for (const m of [resolveCallerDetailed, auditEvent, provisionOrganization, enforceApiRateLimit])
    m.mockReset();
  resolveCallerDetailed.mockResolvedValue(client());
  enforceApiRateLimit.mockReturnValue(null);
  clientRow = { status: "active", organization_id: null, scopes: [PROVISION] };
  provisionOrganization.mockResolvedValue({ outcome: "created", unknownMembers: [] });
});

describe("PUT /api/v1/organizations/{id}", () => {
  it("makes the organization for the provisioning client, and audits it", async () => {
    const res = await put(STATE);
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ result: "created", unknownMembers: [] });
    expect(provisionOrganization).toHaveBeenCalledWith(ORG, STATE);
    expect(resolveCallerDetailed).toHaveBeenCalledWith(expect.anything(), {
      allowOrganizationProvisioning: true,
    });
    expect(auditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: "organization.provisioned",
        outcome: "success",
        organizationId: ORG,
        metadata: expect.objectContaining({ version: 3, members: STATE.members }),
      }),
    );
  });

  it.each(["owner", "manager", "staff", "billing", "admin", "member"])(
    "takes a member as %s",
    async (role) => {
      const members = [{ userId: "ba-owner", role }];
      expect((await put({ ...STATE, members })).status).toBe(201);
      expect(provisionOrganization).toHaveBeenCalledWith(ORG, { ...STATE, members });
    },
  );

  it("answers an update with 200 and names the members it does not know", async () => {
    provisionOrganization.mockResolvedValue({ outcome: "updated", unknownMembers: ["ba-gone"] });
    const res = await put(STATE);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ result: "updated", unknownMembers: ["ba-gone"] });
  });

  it("answers a repeat with 200, and audits nothing because nothing changed", async () => {
    provisionOrganization.mockResolvedValue({ outcome: "unchanged" });
    const res = await put(STATE);
    expect(res.status).toBe(200);
    expect((await res.json()).result).toBe("unchanged");
    expect(auditEvent).not.toHaveBeenCalled();
  });

  it("answers 409 for an organization it did not make, and audits the refusal", async () => {
    provisionOrganization.mockResolvedValue({ outcome: "not_provisioned" });
    const res = await put(STATE);
    expect(res.status).toBe(409);
    expect((await res.json()).reason).toBe("not_provisioned");
    expect(auditEvent).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: "denied", organizationId: null }),
    );
  });

  it("answers the rate limit before it reads the body", async () => {
    enforceApiRateLimit.mockReturnValue(new Response(null, { status: 429 }));
    expect((await put(STATE)).status).toBe(429);
    expect(provisionOrganization).not.toHaveBeenCalled();
  });

  it.each<[string, unknown, string?]>([
    ["an ID that is no UUID", STATE, "org-1"],
    ["no JSON", "{"],
    ["no version", { ...STATE, version: undefined }],
    ["version 0", { ...STATE, version: 0 }],
    ["an empty name", { ...STATE, name: "  " }],
    ["a status it cannot set", { ...STATE, status: "deleted" }],
    ["another role", { ...STATE, members: [{ userId: "a", role: "superuser" }] }],
    ["an unknown field", { ...STATE, slug: "x" }],
    [
      "one person twice",
      {
        ...STATE,
        members: [
          { userId: "a", role: "admin" },
          { userId: "a", role: "member" },
        ],
      },
    ],
  ])("refuses %s (400)", async (_label, body, id) => {
    expect((await put(body, id)).status).toBe(400);
    expect(provisionOrganization).not.toHaveBeenCalled();
  });

  it("answers 401 to a credential the resolver refuses", async () => {
    resolveCallerDetailed.mockResolvedValue({ ok: false, reason: "invalid_credential" });
    const res = await put(STATE);
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain("invalid_token");
    expect(provisionOrganization).not.toHaveBeenCalled();
  });

  it.each([
    ["a super admin's session", client({ kind: "session", jwt: null, grantedScopes: null }), {}],
    [
      "an API key's token",
      client({ jwt: { credential: { kind: "api_key", id: CLIENT_ROW } } }),
      {},
    ],
    ["a `*` credential", client({ grantedScopes: ["*"] }), {}],
    ["Voice's platform client", client({ grantedScopes: ["platform.voice.lookup"] }), {}],
    ["a revoked client", client(), { status: "revoked" }],
    [
      "a client whose creator is suspended",
      client({ access: { status: "suspended", membershipStatus: "active", permissions: [] } }),
      {},
    ],
    [
      "a client whose creator lost their membership",
      client({ access: { status: "active", membershipStatus: "blocked", permissions: [] } }),
      {},
    ],
    ["a client bound to an organization", client(), { organization_id: ORG }],
  ])("answers 403 to %s, audited", async (_label, resolution, row) => {
    resolveCallerDetailed.mockResolvedValue(resolution);
    clientRow = { ...clientRow, ...row };
    expect((await put(STATE)).status).toBe(403);
    expect(provisionOrganization).not.toHaveBeenCalled();
    expect(auditEvent).toHaveBeenCalledWith(
      expect.objectContaining({ eventType: "organization.provisioned", outcome: "denied" }),
    );
  });
});
