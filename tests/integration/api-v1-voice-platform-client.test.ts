import { beforeEach, describe, expect, it, vi } from "vitest";
import type { NextRequest } from "next/server";

/**
 * Registering DevResponse Voice's platform client through
 * `POST /api/v1/admin/oauth-clients` (ADR-0003; token spec rule 12), and
 * keeping its scope fixed on `PATCH /api/v1/admin/oauth-clients/{id}`.
 *
 * The real routes and `platformClientProblem` run, with the real
 * `resolveOrgScope`; the guard, the client repository, the audit and the DB
 * are mocked.
 */
const PLATFORM = "platform.voice.lookup";
const SUPER = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const OTHER = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const ORG = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const CLIENT_ROW = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

const requireApiPermission = vi.fn();
const createOauthClient = vi.fn();
const getOauthClientById = vi.fn();
const updateOauthClient = vi.fn();
const auditEvent = vi.fn();
const state = { existing: undefined as { id: string } | undefined };

vi.mock("@/lib/api-auth/v1-guard.server", () => ({
  requireApiPermission: (...a: unknown[]) => requireApiPermission(...a),
  enforceApiRateLimit: () => null,
}));
vi.mock("@/lib/api-auth/oauth-clients.server", () => ({
  createOauthClient: (...a: unknown[]) => createOauthClient(...a),
  getOauthClientById: (...a: unknown[]) => getOauthClientById(...a),
  updateOauthClient: (...a: unknown[]) => updateOauthClient(...a),
  listOauthClients: vi.fn(),
  revokeOauthClient: vi.fn(),
}));
vi.mock("@/lib/audit.server", () => ({ auditEvent: (...a: unknown[]) => auditEvent(...a) }));
vi.mock("@/db/database", () => {
  function chain(table: string): unknown {
    return new Proxy(
      {},
      {
        get(_t, prop) {
          if (prop === "executeTakeFirst")
            return async () =>
              table === "app_oauth_clients"
                ? state.existing
                : table === "app_users"
                  ? { id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee", status: "active" }
                  : table === "app_user_roles"
                    ? { id: "perm-superuser" }
                    : undefined;
          if (prop === "execute") return async () => [];
          return () => chain(table);
        },
      },
    );
  }
  return { db: { selectFrom: (t: unknown) => chain(String(t).split(" ")[0] ?? "") } };
});

function req(body: unknown, method = "POST"): NextRequest {
  const url = "http://test.local/api/v1/admin/oauth-clients";
  return {
    nextUrl: new URL(url),
    url,
    method,
    headers: new Headers({ "content-type": "application/json" }),
    json: async () => body,
  } as unknown as NextRequest;
}

function caller(over: Record<string, unknown> = {}, access: Record<string, unknown> = {}) {
  return {
    ok: true,
    grant: {
      requestId: "r1",
      caller: {
        kind: "session",
        isBearer: false,
        betterAuthUserId: "ba-super",
        grantedScopes: null,
        impersonatorId: null,
        source: { kind: "session", sessionId: "s1" },
        access: {
          appUserId: SUPER,
          organizationId: ORG,
          status: "active",
          membershipStatus: "active",
          permissions: ["superuser", "admin.clients.manage"],
          orgBound: false,
          ...access,
        },
        ...over,
      },
    },
  };
}

const body = (over: Record<string, unknown> = {}) => ({
  name: "DevResponse Voice",
  scopes: [PLATFORM],
  serviceAppUserId: SUPER,
  ...over,
});

async function post(b: unknown) {
  const { POST } = await import("@/app/api/v1/admin/oauth-clients/route");
  return POST(req(b));
}

beforeEach(() => {
  for (const m of [
    requireApiPermission,
    createOauthClient,
    getOauthClientById,
    updateOauthClient,
    auditEvent,
  ])
    m.mockReset();
  state.existing = undefined;
  requireApiPermission.mockResolvedValue(caller());
  createOauthClient.mockResolvedValue({
    id: CLIENT_ROW,
    client_id: "drk_client",
    name: "DevResponse Voice",
    scopes: [PLATFORM],
    clientSecret: "made-up-secret",
  });
});

describe("registering the platform client", () => {
  it("registers it for a super admin at a browser: no organization, themselves as service user", async () => {
    const res = await post(body());
    expect(res.status).toBe(201);
    expect(createOauthClient).toHaveBeenCalledWith(
      expect.objectContaining({
        scopes: [PLATFORM],
        organizationId: null,
        serviceAppUserId: SUPER,
      }),
    );
    expect(auditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: "oauth_client.created",
        metadata: expect.objectContaining({ platformClient: true }),
      }),
    );
  });

  it.each([
    [
      "a bearer credential",
      caller({ kind: "jwt", isBearer: true }),
      body(),
      "platform_client_needs_browser_session",
    ],
    [
      "an impersonated session",
      caller({ impersonatorId: "ba-x" }),
      body(),
      "platform_client_impersonated",
    ],
    [
      "an org admin",
      caller({}, { permissions: ["admin.clients.manage"] }),
      body(),
      "platform_client_needs_super_admin",
    ],
    [
      "the scope beside another",
      caller(),
      body({ scopes: [PLATFORM, "admin.users.read"] }),
      "platform_scope_not_alone",
    ],
    [
      "an organization",
      caller(),
      body({ organizationId: ORG }),
      "platform_client_bound_to_organization",
    ],
    [
      "another service user",
      caller(),
      body({ serviceAppUserId: OTHER }),
      "platform_client_service_user_not_self",
    ],
  ])("refuses %s", async (_label, guard, b, reason) => {
    requireApiPermission.mockResolvedValue(guard);
    const res = await post(b);
    expect(res.status).toBe(403);
    expect((await res.json()).reason).toBe(reason);
    expect(createOauthClient).not.toHaveBeenCalled();
    expect(auditEvent).toHaveBeenCalledWith(
      expect.objectContaining({ eventType: "oauth_client.create_denied", reason }),
    );
  });

  it("refuses a second one while one is active (409)", async () => {
    state.existing = { id: CLIENT_ROW };
    const res = await post(body());
    expect(res.status).toBe(409);
    expect((await res.json()).reason).toBe("platform_client_exists");
    expect(createOauthClient).not.toHaveBeenCalled();
  });

  it("answers 409 when a concurrent registration wins the unique index", async () => {
    createOauthClient.mockRejectedValue(
      Object.assign(new Error("duplicate"), {
        code: "23505",
        constraint: "app_oauth_clients_one_platform_client",
      }),
    );
    expect((await post(body())).status).toBe(409);
  });
});

describe("registering the client that provisions organizations (ADR-0005)", () => {
  const PROVISION = "platform.organizations.provision";

  it("follows the same rules, with its own scope", async () => {
    expect((await post(body({ name: "AlloPages", scopes: [PROVISION] }))).status).toBe(201);
    expect(createOauthClient).toHaveBeenCalledWith(
      expect.objectContaining({ scopes: [PROVISION], organizationId: null }),
    );
  });

  it("never puts both platform scopes on one client", async () => {
    const res = await post(body({ scopes: [PLATFORM, PROVISION] }));
    expect(res.status).toBe(403);
    expect((await res.json()).reason).toBe("platform_scope_not_alone");
  });

  it("refuses an org admin", async () => {
    requireApiPermission.mockResolvedValue(caller({}, { permissions: ["admin.clients.manage"] }));
    expect((await post(body({ scopes: [PROVISION] }))).status).toBe(403);
    expect(createOauthClient).not.toHaveBeenCalled();
  });

  it("answers 409 when a concurrent registration wins the unique index", async () => {
    createOauthClient.mockRejectedValue(
      Object.assign(new Error("duplicate"), {
        code: "23505",
        constraint: "app_oauth_clients_one_provisioning_client",
      }),
    );
    expect((await post(body({ scopes: [PROVISION] }))).status).toBe(409);
  });
});

describe("registering the client that sets plans (ADR-0006)", () => {
  const PLANS = "platform.plans.write";

  it("follows the same rules, with its own scope", async () => {
    expect((await post(body({ name: "Voice billing", scopes: [PLANS] }))).status).toBe(201);
    expect((await post(body({ scopes: [PLATFORM, PLANS] }))).status).toBe(403);
  });

  it("answers 409 when a concurrent registration wins the unique index", async () => {
    createOauthClient.mockRejectedValue(
      Object.assign(new Error("duplicate"), {
        code: "23505",
        constraint: "app_oauth_clients_one_plans_client",
      }),
    );
    expect((await post(body({ scopes: [PLANS] }))).status).toBe(409);
  });
});

describe("PATCH on the platform client", () => {
  it.each([PLATFORM, "platform.organizations.provision", "platform.plans.write"])(
    "refuses any change of %s",
    async (scope) => {
      getOauthClientById.mockResolvedValue({
        id: CLIENT_ROW,
        organization_id: null,
        app_user_id: SUPER,
        scopes: [scope],
      });
      const { PATCH } = await import("@/app/api/v1/admin/oauth-clients/[id]/route");
      const res = await PATCH(req({ scopes: ["admin.users.read"] }, "PATCH"), {
        params: Promise.resolve({ id: CLIENT_ROW }),
      });
      expect(res.status).toBe(403);
      expect((await res.json()).reason).toBe("platform_client_scopes_fixed");
      expect(updateOauthClient).not.toHaveBeenCalled();
    },
  );
});
