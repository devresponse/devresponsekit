import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NextRequest } from "next/server";
import type * as AuthStatusModule from "@/lib/auth-status";
import type * as Route from "@/app/api/administrator/users/[id]/app-roles/route";

/**
 * ADR-0001 — role assignment scoping (POST/DELETE app-roles).
 *
 * The target user is already org-scoped by `resolveTargetUser` (covered in
 * user-target.server tests, mocked here). This suite pins the ASSIGNMENT
 * scoping the P0 work added:
 *   - the body `organizationId` must be in the actor's org (else 404),
 *   - the role must belong to the actor's org (global/foreign role → 404),
 *   - a non-superadmin may NOT assign a role that carries the `superuser`
 *     marker (privilege escalation → 403); a SUPERADMIN may.
 *   - the target must hold an ACTIVE membership in the assignment's org, for
 *     every caller (F-154; the status filter itself is pinned against
 *     Postgres in tests/db/grant-eligibility.db.test.ts).
 */
const sessionGetter = vi.fn();
const accessGetter = vi.fn();
const auditMock = vi.fn();

const state: {
  role: { id: string; key: string; organization_id: string | null } | undefined;
  org: { id: string } | undefined;
  /** Permission keys the assigned role confers (AUTHZ-3 subset check). */
  conferredPermKeys: { key: string }[];
  /**
   * Rows `activeGlobalSuperuserGrants` sees — every (user, org, role) triple
   * that currently confers global superuser authority (REVOKE-2). Empty by
   * default: a platform with nothing to protect must behave exactly as before.
   */
  superuserGrants: { app_user_id: string; organization_id: string; role_id: string }[];
  /**
   * Rows `grantEligibleUserIds` sees: the target's ACTIVE membership in the
   * assignment's org (F-154). Present by default, so the scoping tests below
   * reach the checks they pin.
   */
  eligibleMembers: { app_user_id: string }[];
} = {
  role: undefined,
  org: undefined,
  conferredPermKeys: [],
  superuserGrants: [],
  eligibleMembers: [],
};

vi.mock("@/lib/auth-guard", () => ({ getCurrentSession: () => sessionGetter() }));
vi.mock("@/lib/auth-status", async () => {
  const actual = await vi.importActual<typeof AuthStatusModule>("@/lib/auth-status");
  return { ...actual, getUserAccessContext: (id: string) => accessGetter(id) };
});
vi.mock("@/lib/admin/audit-helpers.server", () => ({
  auditUserAction: (...a: unknown[]) => auditMock(...a),
}));
// requireAdminPermission writes a denial audit row through this module.
vi.mock("@/lib/audit.server", () => ({ auditEvent: (...a: unknown[]) => auditMock(...a) }));
// Target resolution is exercised elsewhere; here it always resolves so the
// tests reach the role/org scoping under test.
vi.mock("@/lib/admin/user-target.server", () => ({
  resolveTargetUser: async () => ({
    appUserId: "u-target",
    betterAuthUserId: "ba-target",
    primaryEmail: "target@x.com",
  }),
  isResolvedUserResponse: (v: unknown) => v instanceof Response,
}));

function tableKey(t: unknown): string {
  return String(t).split(" ")[0] ?? "";
}
function firstFor(table: string) {
  if (table === "app_roles") return state.role;
  if (table === "app_organizations") return state.org;
  return undefined;
}
function execFor(table: string): unknown[] {
  // permissionKeysForRoles(...) selects the role's conferred permission keys.
  if (table === "app_role_permissions") return state.conferredPermKeys;
  // activeGlobalSuperuserGrants(...) reads the surviving superuser grants.
  if (table === "app_user_roles") return state.superuserGrants;
  // grantEligibleUserIds(...) reads the target's active membership (F-154).
  if (table === "app_organization_memberships") return state.eligibleMembers;
  return [];
}
function makeChain(table: string): unknown {
  return new Proxy(
    {},
    {
      get(_t, prop) {
        if (prop === "executeTakeFirst") return async () => firstFor(table);
        if (prop === "execute") return async () => execFor(table);
        return (...args: unknown[]) => {
          const cb = args[0];
          if (typeof cb === "function") {
            try {
              (cb as (x: unknown) => unknown)(makeChain(table));
            } catch {
              /* eb/oc stub best-effort */
            }
          }
          return makeChain(table);
        };
      },
    },
  );
}
vi.mock("@/db/database", () => ({
  db: {
    selectFrom: (t: unknown) => makeChain(tableKey(t)),
    transaction: () => ({
      execute: async (cb: (trx: unknown) => Promise<unknown>) =>
        cb({
          insertInto: () => makeChain("trx"),
          deleteFrom: () => makeChain("trx"),
          // REVOKE-2 runs its check on the ENCLOSING transaction, so the trx
          // stub must be able to read as well as write.
          selectFrom: (t: unknown) => makeChain(tableKey(t)),
        }),
    }),
  },
}));

const ORG_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ORG_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const ROLE = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const USER = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

function orgAdmin(perms: string[]): AuthStatusModule.UserAccessContext {
  return {
    appUserId: "admin-1",
    primaryEmail: "admin@org-a.com",
    status: "active",
    organizationId: ORG_A,
    membershipStatus: "active",
    preferredLocale: "en",
    permissions: perms,
  };
}
function superadmin(perms: string[]): AuthStatusModule.UserAccessContext {
  return { ...orgAdmin(perms), organizationId: null, permissions: [...perms, "superuser"] };
}

function jsonReq(body: unknown): NextRequest {
  return {
    nextUrl: new URL(`http://test.local/api/administrator/users/${USER}/app-roles`),
    url: `http://test.local/api/administrator/users/${USER}/app-roles`,
    headers: new Headers({ "content-type": "application/json" }),
    json: async () => body,
  } as unknown as NextRequest;
}
const ctx = { params: Promise.resolve({ id: USER }) };
const body = (organizationId: string) => ({ roleId: ROLE, organizationId });

/**
 * F-58: the refusal's row, filed under the assignment's org and naming the
 * user, the role and the keys the actor could not confer. It is the only row.
 */
function expectConferralDenied(action: string, roleKey: string, unheld: string[]): void {
  expect(auditMock).toHaveBeenCalledTimes(1);
  expect(auditMock).toHaveBeenCalledWith(
    expect.objectContaining({
      eventType: "admin.permission.conferral_denied",
      outcome: "denied",
      actorBetterAuthUserId: "ba-actor",
      appUserId: "u-target",
      organizationId: ORG_A,
      email: "target@x.com",
      reason: "unheld_permissions",
      metadata: { action, roleId: ROLE, roleKey, unheldPermissions: unheld },
    }),
  );
}

let GET: typeof Route.GET;
let POST: typeof Route.POST;
let DELETE: typeof Route.DELETE;

beforeEach(async () => {
  for (const m of [sessionGetter, accessGetter, auditMock]) m.mockReset();
  state.role = { id: ROLE, key: "editor", organization_id: ORG_A };
  state.org = { id: ORG_A };
  state.conferredPermKeys = [];
  state.superuserGrants = [];
  state.eligibleMembers = [{ app_user_id: "u-target" }];
  sessionGetter.mockResolvedValue({ user: { id: "ba-actor" } });
  ({ GET, POST, DELETE } = await import("@/app/api/administrator/users/[id]/app-roles/route"));
});
afterEach(() => vi.resetModules());

describe("GET /users/[id]/app-roles — listing scope (A3)", () => {
  it("ORG ADMIN gets 200 (assignments scoped to their org)", async () => {
    accessGetter.mockResolvedValue(orgAdmin(["admin.roles.assign"]));
    const res = await GET(jsonReq(undefined), ctx);
    expect(res.status).toBe(200);
  });

  it("a null-scope admin gets an empty list (no foreign-org assignment leak)", async () => {
    accessGetter.mockResolvedValue({ ...orgAdmin(["admin.roles.assign"]), organizationId: null });
    const res = await GET(jsonReq(undefined), ctx);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { assignments: unknown[] };
    expect(body.assignments).toEqual([]);
  });
});

describe("POST /users/[id]/app-roles — assignment scoping", () => {
  it("ORG ADMIN assigns a role in their own org (201)", async () => {
    accessGetter.mockResolvedValue(orgAdmin(["admin.roles.assign"]));
    const res = await POST(jsonReq(body(ORG_A)), ctx);
    expect(res.status).toBe(201);
  });

  it("404 when the body organizationId is a foreign org", async () => {
    state.role = { id: ROLE, key: "editor", organization_id: ORG_B };
    state.org = { id: ORG_B };
    accessGetter.mockResolvedValue(orgAdmin(["admin.roles.assign"]));
    const res = await POST(jsonReq(body(ORG_B)), ctx);
    expect(res.status).toBe(404);
  });

  it("404 when the role belongs to another org (even if the org arg is theirs)", async () => {
    state.role = { id: ROLE, key: "editor", organization_id: ORG_B };
    accessGetter.mockResolvedValue(orgAdmin(["admin.roles.assign"]));
    const res = await POST(jsonReq(body(ORG_A)), ctx);
    expect(res.status).toBe(404);
  });

  it("404 when assigning a GLOBAL role (org admins cannot)", async () => {
    state.role = { id: ROLE, key: "global", organization_id: null };
    accessGetter.mockResolvedValue(orgAdmin(["admin.roles.assign"]));
    const res = await POST(jsonReq(body(ORG_A)), ctx);
    expect(res.status).toBe(404);
  });

  it("403 when a non-superadmin assigns a role granting `superuser`, audited (F-58)", async () => {
    state.conferredPermKeys = [{ key: "superuser" }];
    accessGetter.mockResolvedValue(orgAdmin(["admin.roles.assign"]));
    const res = await POST(jsonReq(body(ORG_A)), ctx);
    expect(res.status).toBe(403);
    expectConferralDenied("role_assign", "editor", ["superuser"]);
  });

  it("403 when a non-superadmin assigns a role conferring a permission they lack (AUTHZ-3)", async () => {
    state.conferredPermKeys = [{ key: "admin.users.delete" }];
    accessGetter.mockResolvedValue(orgAdmin(["admin.roles.assign"]));
    const res = await POST(jsonReq(body(ORG_A)), ctx);
    expect(res.status).toBe(403);
    expectConferralDenied("role_assign", "editor", ["admin.users.delete"]);
  });

  it("201 when the role's permissions are a subset the actor holds (AUTHZ-3)", async () => {
    state.conferredPermKeys = [{ key: "admin.users.read" }];
    accessGetter.mockResolvedValue(orgAdmin(["admin.roles.assign", "admin.users.read"]));
    const res = await POST(jsonReq(body(ORG_A)), ctx);
    expect(res.status).toBe(201);
  });

  it("SUPERADMIN MAY assign a role granting `superuser` (201)", async () => {
    state.role = { id: ROLE, key: "superuser", organization_id: null };
    state.org = { id: ORG_A };
    state.conferredPermKeys = [{ key: "superuser" }];
    accessGetter.mockResolvedValue(superadmin(["admin.roles.assign"]));
    const res = await POST(jsonReq(body(ORG_A)), ctx);
    expect(res.status).toBe(201);
  });

  it("409 role_organization_mismatch when a SUPERADMIN pairs an org-B role with an org-A membership (review #218)", async () => {
    // A SUPERADMIN can access every org, so the scope checks alone let this
    // through; the row is unrepresentable since migration 0005, and the
    // route must say why instead of surfacing the trigger's error.
    state.role = { id: ROLE, key: "editor", organization_id: ORG_B };
    state.org = { id: ORG_A };
    accessGetter.mockResolvedValue(superadmin(["admin.roles.assign"]));
    const res = await POST(jsonReq(body(ORG_A)), ctx);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      error: "role_organization_mismatch",
      message: "errors.role_organization_mismatch",
    });
    expect(auditMock).not.toHaveBeenCalledWith(
      "admin.user.role_assigned",
      expect.anything(),
      expect.anything(),
    );
  });

  it("409 plan_role_read_only for a plan role, also to a SUPERADMIN (ADR-0006)", async () => {
    accessGetter.mockResolvedValue(superadmin(["admin.roles.assign"]));
    state.role = { id: ROLE, key: "plan.pro.v1", organization_id: null };
    state.org = { id: ORG_A };
    const res = await POST(jsonReq(body(ORG_A)), ctx);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "plan_role_read_only" });
    // Any other global role is still a SUPERADMIN's to give.
    state.role = { id: ROLE, key: "auditor", organization_id: null };
    expect((await POST(jsonReq(body(ORG_A)), ctx)).status).toBe(201);
  });

  it("SUPERADMIN assigns an org-B role INSIDE org B (201) — same-org is the rule, not superadmin-ness", async () => {
    state.role = { id: ROLE, key: "editor", organization_id: ORG_B };
    state.org = { id: ORG_B };
    accessGetter.mockResolvedValue(superadmin(["admin.roles.assign"]));
    const res = await POST(jsonReq(body(ORG_B)), ctx);
    expect(res.status).toBe(201);
  });

  it.each([
    ["an ORG ADMIN", () => orgAdmin(["admin.roles.assign"])],
    // The case that had no check at all: a superadmin reaches every org, so
    // nothing else ties the assignment's org to the user's memberships.
    ["a SUPERADMIN", () => superadmin(["admin.roles.assign"])],
  ])(
    "404 user_not_found when %s assigns in an org the target is not an ACTIVE member of (F-154)",
    async (_label, actor) => {
      state.eligibleMembers = [];
      accessGetter.mockResolvedValue(actor());
      const res = await POST(jsonReq(body(ORG_A)), ctx);
      expect(res.status).toBe(404);
      expect(await res.json()).toMatchObject({ error: "user_not_found" });
      expect(auditMock).not.toHaveBeenCalledWith(
        "admin.user.role_assigned",
        expect.anything(),
        expect.anything(),
      );
    },
  );

  it("400 on an invalid body", async () => {
    accessGetter.mockResolvedValue(orgAdmin(["admin.roles.assign"]));
    const res = await POST(jsonReq({ roleId: "not-a-uuid" }), ctx);
    expect(res.status).toBe(400);
  });

  it("403 when the caller lacks admin.roles.assign", async () => {
    accessGetter.mockResolvedValue(orgAdmin(["admin.roles.read"]));
    const res = await POST(jsonReq(body(ORG_A)), ctx);
    expect(res.status).toBe(403);
  });
});

describe("DELETE /users/[id]/app-roles — revocation scoping", () => {
  it("ORG ADMIN revokes within their own org (200)", async () => {
    accessGetter.mockResolvedValue(orgAdmin(["admin.roles.assign"]));
    const res = await DELETE(jsonReq(body(ORG_A)), ctx);
    expect(res.status).toBe(200);
  });

  it("404 when revoking against a foreign org arg", async () => {
    accessGetter.mockResolvedValue(orgAdmin(["admin.roles.assign"]));
    const res = await DELETE(jsonReq(body(ORG_B)), ctx);
    expect(res.status).toBe(404);
  });

  it("404 when the role belongs to another org", async () => {
    state.role = { id: ROLE, key: "editor", organization_id: ORG_B };
    accessGetter.mockResolvedValue(orgAdmin(["admin.roles.assign"]));
    const res = await DELETE(jsonReq(body(ORG_A)), ctx);
    expect(res.status).toBe(404);
  });
});

/**
 * REVOKE-1 — the AUTHZ-3 conferral guard, applied to the REVOKE.
 *
 * The mirror image of the POST suite above: the same subset test, the same
 * 403, the same SUPERADMIN exemption — measured against the permissions the
 * revoked role confers.
 */
describe("DELETE /users/[id]/app-roles — conferral symmetry (REVOKE-1)", () => {
  it("403 when an ORG ADMIN revokes the org-scoped `superuser` role", async () => {
    // The exact lockout the finding describes: a delegated admin of the
    // DEFAULT org cannot grant `superuser`, so they must not be able to take
    // it away either — nobody below a superadmin could put it back.
    state.role = { id: ROLE, key: "superuser", organization_id: ORG_A };
    state.conferredPermKeys = [{ key: "superuser" }];
    accessGetter.mockResolvedValue(orgAdmin(["admin.roles.assign"]));
    const res = await DELETE(jsonReq(body(ORG_A)), ctx);
    expect(res.status).toBe(403);
    expect(auditMock).not.toHaveBeenCalledWith(
      "admin.user.role_revoked",
      expect.anything(),
      expect.anything(),
    );
    // F-58: the attempt itself is on record, as the grant's refusal is.
    expectConferralDenied("role_revoke", "superuser", ["superuser"]);
  });

  it("403 when an ORG ADMIN revokes a role conferring a permission they lack", async () => {
    state.conferredPermKeys = [{ key: "admin.users.delete" }];
    accessGetter.mockResolvedValue(orgAdmin(["admin.roles.assign"]));
    expect((await DELETE(jsonReq(body(ORG_A)), ctx)).status).toBe(403);
    expectConferralDenied("role_revoke", "editor", ["admin.users.delete"]);
  });

  it("200 when the revoked role's permissions are a subset the actor holds", async () => {
    state.conferredPermKeys = [{ key: "admin.users.read" }];
    accessGetter.mockResolvedValue(orgAdmin(["admin.roles.assign", "admin.users.read"]));
    expect((await DELETE(jsonReq(body(ORG_A)), ctx)).status).toBe(200);
  });

  it("SUPERADMIN MAY revoke a `superuser` role while another superadmin remains (200)", async () => {
    state.role = { id: ROLE, key: "superuser", organization_id: ORG_A };
    state.conferredPermKeys = [{ key: "superuser" }];
    state.superuserGrants = [
      { app_user_id: "u-target", organization_id: ORG_A, role_id: ROLE },
      { app_user_id: "u-other", organization_id: ORG_A, role_id: ROLE },
    ];
    accessGetter.mockResolvedValue(superadmin(["admin.roles.assign"]));
    expect((await DELETE(jsonReq(body(ORG_A)), ctx)).status).toBe(200);
  });
});

/** REVOKE-2 — the last global superadmin cannot be revoked away. */
describe("DELETE /users/[id]/app-roles — last-superadmin invariant (REVOKE-2)", () => {
  it("409 `last_superadmin` when the assignment is the only remaining grant", async () => {
    state.role = { id: ROLE, key: "superuser", organization_id: ORG_A };
    state.conferredPermKeys = [{ key: "superuser" }];
    state.superuserGrants = [{ app_user_id: "u-target", organization_id: ORG_A, role_id: ROLE }];
    accessGetter.mockResolvedValue(superadmin(["admin.roles.assign"]));
    const res = await DELETE(jsonReq(body(ORG_A)), ctx);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      error: "last_superadmin",
      message: "errors.last_superadmin",
    });
    // Denial is audited under its own event type, and the success row is not.
    expect(auditMock).toHaveBeenCalledWith(
      "admin.superuser.revocation_denied",
      "denied",
      expect.objectContaining({ reason: "last_global_superuser" }),
    );
    expect(auditMock).not.toHaveBeenCalledWith(
      "admin.user.role_revoked",
      expect.anything(),
      expect.anything(),
    );
  });

  it("200 when the grants are empty — nothing to protect, ordinary revocation", async () => {
    // A platform with no direct-assignment superadmin must not have every
    // revocation refused; the invariant only guards the FINAL one.
    state.superuserGrants = [];
    accessGetter.mockResolvedValue(superadmin(["admin.roles.assign"]));
    expect((await DELETE(jsonReq(body(ORG_A)), ctx)).status).toBe(200);
  });

  it("200 when the revoked assignment is not a superuser grant at all", async () => {
    state.superuserGrants = [
      { app_user_id: "u-other", organization_id: ORG_B, role_id: "r-super" },
    ];
    state.conferredPermKeys = [{ key: "admin.users.read" }];
    accessGetter.mockResolvedValue(orgAdmin(["admin.roles.assign", "admin.users.read"]));
    expect((await DELETE(jsonReq(body(ORG_A)), ctx)).status).toBe(200);
  });
});
