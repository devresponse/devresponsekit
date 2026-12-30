import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

/**
 * `PUT /api/v1/organizations/{id}/plan` (ADR-0006): the real route and guard
 * run; the caller resolver, the client row, the writer and the audit are mocked.
 * What the writer does is in tests/db/organization-plans.db.test.ts.
 */
const ORG = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const CLIENT_ROW = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const PLANS = "platform.plans.write";

const resolveCallerDetailed = vi.fn();
const auditEvent = vi.fn();
const setOrganizationPlan = vi.fn();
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
vi.mock("@/lib/plans/organization-plan.server", () => ({
  setOrganizationPlan: (...a: unknown[]) => setOrganizationPlan(...a),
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
      grantedScopes: [PLANS],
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
  plan: { key: "pro", version: 1, name: "Pro", features: ["texts", "campaigns"] },
  endsAt: "2027-01-31T00:00:00.000Z",
};

async function put(body: unknown, id = ORG) {
  const { PUT } = await import("@/app/api/v1/organizations/[id]/plan/route");
  return PUT(
    new NextRequest(`http://test.local/api/v1/organizations/${id}/plan`, {
      method: "PUT",
      headers: { authorization: "Bearer a.b.c", "content-type": "application/json" },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
    { params: Promise.resolve({ id }) },
  );
}

beforeEach(() => {
  for (const m of [resolveCallerDetailed, auditEvent, setOrganizationPlan, enforceApiRateLimit])
    m.mockReset();
  resolveCallerDetailed.mockResolvedValue(client());
  enforceApiRateLimit.mockReturnValue(null);
  clientRow = { status: "active", organization_id: null, scopes: [PLANS] };
  setOrganizationPlan.mockResolvedValue({ outcome: "applied", version: 3, unknownFeatures: [] });
});

describe("PUT /api/v1/organizations/{id}/plan", () => {
  it("sets the plan for Voice's billing, and audits it", async () => {
    const res = await put(STATE);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ result: "applied", version: 3, unknownFeatures: [] });
    expect(setOrganizationPlan).toHaveBeenCalledWith(ORG, {
      ...STATE,
      endsAt: new Date(STATE.endsAt),
    });
    expect(resolveCallerDetailed).toHaveBeenCalledWith(expect.anything(), {
      allowOrganizationPlans: true,
    });
    expect(auditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: "organization.plan_set",
        outcome: "success",
        organizationId: ORG,
        metadata: expect.objectContaining({ version: 3, plan: "pro v1" }),
      }),
    );
  });

  it("takes a plan with no end, and names the features it doesn't know", async () => {
    setOrganizationPlan.mockResolvedValue({
      outcome: "applied",
      version: 3,
      unknownFeatures: ["fax"],
    });
    const res = await put({ ...STATE, endsAt: null });
    expect(await res.json()).toEqual({ result: "applied", version: 3, unknownFeatures: ["fax"] });
    expect(setOrganizationPlan).toHaveBeenCalledWith(ORG, { ...STATE, endsAt: null });
  });

  it("answers a repeat with 200 and the version it holds, and audits nothing", async () => {
    setOrganizationPlan.mockResolvedValue({ outcome: "unchanged", version: 7 });
    const res = await put(STATE);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ result: "unchanged", version: 7, unknownFeatures: [] });
    expect(auditEvent).not.toHaveBeenCalled();
  });

  it("answers 404 for an organization the kit doesn't have", async () => {
    setOrganizationPlan.mockResolvedValue({ outcome: "not_found" });
    expect((await put(STATE)).status).toBe(404);
  });

  it("answers the rate limit before it reads the body", async () => {
    enforceApiRateLimit.mockReturnValue(new Response(null, { status: 429 }));
    expect((await put(STATE)).status).toBe(429);
    expect(setOrganizationPlan).not.toHaveBeenCalled();
  });

  it.each<[string, unknown, string?]>([
    ["an ID that is no UUID", STATE, "org-1"],
    ["no JSON", "{"],
    ["version 0", { ...STATE, version: 0 }],
    ["a tier key that is no key", { ...STATE, plan: { ...STATE.plan, key: "Pro.v1" } }],
    ["a feature that is no key", { ...STATE, plan: { ...STATE.plan, features: ["admin.users"] } }],
    ["no end said", { ...STATE, endsAt: undefined }],
    ["an end that is no time", { ...STATE, endsAt: "tomorrow" }],
    ["an unknown field", { ...STATE, role: "superuser" }],
  ])("refuses %s (400)", async (_label, body, id) => {
    expect((await put(body, id)).status).toBe(400);
    expect(setOrganizationPlan).not.toHaveBeenCalled();
  });

  it("answers 401 to a credential the resolver refuses", async () => {
    resolveCallerDetailed.mockResolvedValue({ ok: false, reason: "invalid_credential" });
    const res = await put(STATE);
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain("invalid_token");
    expect(setOrganizationPlan).not.toHaveBeenCalled();
  });

  it.each([
    ["a super admin's session", client({ kind: "session", jwt: null, grantedScopes: null }), {}],
    [
      "an API key's token",
      client({ jwt: { credential: { kind: "api_key", id: CLIENT_ROW } } }),
      {},
    ],
    ["a `*` credential", client({ grantedScopes: ["*"] }), {}],
    ["Voice's lookup client", client({ grantedScopes: ["platform.voice.lookup"] }), {}],
    [
      "the provisioning client",
      client({ grantedScopes: ["platform.organizations.provision"] }),
      {},
    ],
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
    expect(setOrganizationPlan).not.toHaveBeenCalled();
    expect(auditEvent).toHaveBeenCalledWith(
      expect.objectContaining({ eventType: "organization.plan_set", outcome: "denied" }),
    );
  });
});
