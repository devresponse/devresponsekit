import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NextRequest } from "next/server";
import type * as AuthStatusModule from "@/lib/auth-status";
import type * as ListRoute from "@/app/api/administrator/groups/route";
import type * as IdRoute from "@/app/api/administrator/groups/[id]/route";
import type * as RolesRoute from "@/app/api/administrator/groups/[id]/roles/route";
import type * as MembersRoute from "@/app/api/administrator/groups/[id]/members/route";
import type * as UserGroupsRoute from "@/app/api/administrator/users/[id]/groups/route";
import type * as UserTargetModule from "@/lib/admin/user-target.server";
import { groupEtag } from "@/lib/admin/record-etag.server";
import { expectResponseMatchesSpec } from "../helpers/openapi-response";
import { pgUniqueViolation } from "../helpers/pg-errors";

/**
 * ADR-0002 organization groups — handler contract + ADR-0001 tenant
 * isolation: org-scoped CRUD, the same-org constraint on bundled roles, the
 * SUPERADMIN-only superuser-bundle guard, and the org-membership constraint
 * on group membership.
 */
const sessionGetter = vi.fn();
const accessGetter = vi.fn();
const auditMock = vi.fn();

const state: {
  group: Record<string, unknown> | undefined;
  org: { id: string } | undefined;
  roles: Array<{ id: string; organization_id: string | null }>;
  /** Permission keys the bundled roles confer (AUTHZ-3 subset check). */
  conferredPermKeys: { key: string; role_id?: string }[];
  eligibleMembers: Array<{ app_user_id: string }>;
  membership: { id: string } | undefined;
  listExec: unknown[];
  /**
   * What the `app_group_roles` write's `RETURNING` reports (F-38): the rows the
   * insert actually created / the delete actually removed.
   */
  groupRolesInserted: { role_id: string }[];
  groupRolesDeleted: { role_id: string }[];
  /** Every `.values(...)` payload an insert was given. */
  insertedValues: unknown[];
  /** Thrown by the group insert's `executeTakeFirstOrThrow`, when set. */
  insertError: Error | undefined;
} = {
  group: undefined,
  org: undefined,
  roles: [],
  conferredPermKeys: [],
  eligibleMembers: [],
  membership: undefined,
  listExec: [],
  groupRolesInserted: [],
  groupRolesDeleted: [],
  insertedValues: [],
  insertError: undefined,
};

vi.mock("@/lib/auth-guard", () => ({ getCurrentSession: () => sessionGetter() }));
vi.mock("@/lib/auth-status", async () => {
  const actual = await vi.importActual<typeof AuthStatusModule>("@/lib/auth-status");
  return { ...actual, getUserAccessContext: (id: string) => accessGetter(id) };
});
vi.mock("@/lib/admin/audit-helpers.server", () => ({
  auditOrgAction: (...a: unknown[]) => auditMock(...a),
}));
vi.mock("@/lib/audit.server", () => ({ auditEvent: (...a: unknown[]) => auditMock(...a) }));
vi.mock("@/lib/admin/user-target.server", async () => {
  const actual = await vi.importActual<typeof UserTargetModule>("@/lib/admin/user-target.server");
  return {
    ...actual, // keep the real isUuid
    resolveTargetUser: async () => ({
      appUserId: "u-target",
      betterAuthUserId: "ba-target",
      primaryEmail: "t@x.com",
    }),
    isResolvedUserResponse: (v: unknown) => v instanceof Response,
  };
});

function tableKey(t: unknown): string {
  return String(t).split(" ")[0] ?? "";
}
function firstFor(table: string): unknown {
  if (table === "app_groups") return state.group;
  if (table === "app_organizations") return state.org;
  if (table === "app_organization_memberships") return state.membership;
  if (table === "app_group_roles" || table === "app_group_memberships")
    return { c: "0", total: "0" };
  return { total: "0", c: "0" };
}
function execFor(table: string): unknown[] {
  if (table === "insert:app_group_roles") return state.groupRolesInserted;
  if (table === "delete:app_group_roles") return state.groupRolesDeleted;
  if (table === "app_roles") return state.roles;
  // permissionKeysForRoles(...) selects the bundled roles' conferred keys.
  if (table === "app_role_permissions") return state.conferredPermKeys;
  // permissionKeysForGroup(...) selects from app_group_roles → the keys the
  // group confers to its members (AUTHZ-3 membership escalation guard).
  if (table === "app_group_roles") return state.conferredPermKeys;
  if (table === "app_organization_memberships") return state.eligibleMembers;
  return state.listExec;
}
function makeChain(table: string): unknown {
  return new Proxy(
    {},
    {
      get(_t, prop) {
        if (prop === "executeTakeFirst") return async () => firstFor(table);
        if (prop === "executeTakeFirstOrThrow")
          return async () => {
            if (state.insertError) throw state.insertError;
            return { id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee", key: "new" };
          };
        if (prop === "execute") return async () => execFor(table);
        return (...args: unknown[]) => {
          if (prop === "values") state.insertedValues.push(args[0]);
          const cb = args[0];
          if (typeof cb === "function") {
            try {
              (cb as (x: unknown) => unknown)(makeChain(table));
            } catch {
              /* eb/oc stub */
            }
          }
          return makeChain(table);
        };
      },
    },
  );
}
/** Tables a handler issued a DELETE against — a refusal must leave this empty. */
const deletedTables: string[] = [];
/** The `app_group_roles` writes answer from their own RETURNING fixtures (F-38). */
function writeChain(kind: "insert" | "delete", t: unknown): unknown {
  const table = tableKey(t);
  return makeChain(table === "app_group_roles" ? `${kind}:${table}` : table);
}
vi.mock("@/db/database", () => {
  const handle = {
    selectFrom: (t: unknown) => makeChain(tableKey(t)),
    insertInto: (t: unknown) => writeChain("insert", t),
    updateTable: (t: unknown) => makeChain(tableKey(t)),
    deleteFrom: (t: unknown) => {
      deletedTables.push(tableKey(t));
      return writeChain("delete", t);
    },
  };
  return {
    db: {
      ...handle,
      // F-38 (the roles PATCH) and F-39 (the group PATCH) write in one
      // transaction; its handle answers exactly as `db` does.
      transaction: () => ({
        execute: async (cb: (trx: unknown) => Promise<unknown>) => cb(handle),
      }),
    },
  };
});

const ORG_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ORG_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const GROUP = "11111111-1111-4111-8111-111111111111";
const ROLE = "22222222-2222-4222-8222-222222222222";
const USER = "33333333-3333-4333-8333-333333333333";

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
function nullScopeAdmin(perms: string[]): AuthStatusModule.UserAccessContext {
  return { ...orgAdmin(perms), organizationId: null };
}

function req(
  path: string,
  init?: { method?: string; body?: unknown; headers?: Record<string, string> },
): NextRequest {
  const url = `http://test.local/api/administrator/${path}`;
  return {
    nextUrl: new URL(url),
    url,
    method: init?.method ?? "GET",
    headers: new Headers({ "content-type": "application/json", ...init?.headers }),
    json: async () => init?.body,
  } as unknown as NextRequest;
}
const groupCtx = { params: Promise.resolve({ id: GROUP }) };
const userCtx = { params: Promise.resolve({ id: USER }) };

/**
 * F-58: the row an AUTHZ-3 / REVOKE-1 refusal writes (`refuseUnconferrable`),
 * filed under the group's org and naming the operation and the refused keys.
 * It is the only row: nothing was granted or revoked.
 */
function expectConferralDenied(row: Record<string, unknown>): void {
  expect(auditMock).toHaveBeenCalledTimes(1);
  expect(auditMock).toHaveBeenCalledWith(
    expect.objectContaining({
      eventType: "admin.permission.conferral_denied",
      outcome: "denied",
      actorBetterAuthUserId: "ba-actor",
      organizationId: ORG_A,
      reason: "unheld_permissions",
      ...row,
    }),
  );
}

let list: typeof ListRoute;
let byId: typeof IdRoute;
let roles: typeof RolesRoute;
let members: typeof MembersRoute;
let userGroups: typeof UserGroupsRoute;

beforeEach(async () => {
  for (const m of [sessionGetter, accessGetter, auditMock]) m.mockReset();
  deletedTables.length = 0;
  state.group = {
    id: GROUP,
    organization_id: ORG_A,
    key: "marketing",
    name: "Marketing",
    description: null,
    created_at: "2026-01-01",
  };
  state.org = { id: ORG_A };
  state.roles = [{ id: ROLE, organization_id: ORG_A }];
  state.conferredPermKeys = [];
  state.eligibleMembers = [{ app_user_id: USER }];
  state.membership = { id: "m-1" };
  state.listExec = [];
  state.groupRolesInserted = [];
  state.groupRolesDeleted = [];
  state.insertedValues = [];
  state.insertError = undefined;
  sessionGetter.mockResolvedValue({ user: { id: "ba-actor" } });
  list = await import("@/app/api/administrator/groups/route");
  byId = await import("@/app/api/administrator/groups/[id]/route");
  roles = await import("@/app/api/administrator/groups/[id]/roles/route");
  members = await import("@/app/api/administrator/groups/[id]/members/route");
  userGroups = await import("@/app/api/administrator/users/[id]/groups/route");
});
afterEach(() => vi.resetModules());

describe("groups list + create", () => {
  it("null-scope admin gets an EMPTY list", async () => {
    accessGetter.mockResolvedValue(nullScopeAdmin(["admin.groups.read"]));
    state.group = { total: "5" };
    const res = await list.GET(req("groups"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { items: unknown[]; total: number };
    expect(body.items).toHaveLength(0);
    expect(body.total).toBe(0);
  });

  it("ORG ADMIN list is org-scoped (200)", async () => {
    accessGetter.mockResolvedValue(orgAdmin(["admin.groups.read"]));
    state.group = { total: "0" };
    expect((await list.GET(req("groups"))).status).toBe(200);
  });

  it("ORG ADMIN creates a group in their own org (201, the spec's KeyCreated, F-74)", async () => {
    accessGetter.mockResolvedValue(orgAdmin(["admin.groups.create"]));
    const res = await list.POST(
      req("groups", { method: "POST", body: { key: "team.x", name: "Team X" } }),
    );
    expect(res.status).toBe(201);
    await expectResponseMatchesSpec(res, "admin", "post", "/groups");
  });

  it("409 key_taken on the (organization_id, key) unique, whatever the server's message language (F-132)", async () => {
    accessGetter.mockResolvedValue(orgAdmin(["admin.groups.create"]));
    state.insertError = pgUniqueViolation("app_groups_organization_id_key_key");
    const res = await list.POST(
      req("groups", { method: "POST", body: { key: "team.x", name: "Team X" } }),
    );
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "key_taken" });
    expect(auditMock).not.toHaveBeenCalled();
  });

  it("SUPERADMIN must name a target org (400 when omitted)", async () => {
    accessGetter.mockResolvedValue(superadmin(["admin.groups.create"]));
    const res = await list.POST(
      req("groups", { method: "POST", body: { key: "team.x", name: "Team X" } }),
    );
    expect(res.status).toBe(400);
  });

  it("403 when caller lacks admin.groups.create", async () => {
    accessGetter.mockResolvedValue(orgAdmin(["admin.groups.read"]));
    expect(
      (await list.POST(req("groups", { method: "POST", body: { key: "k", name: "N" } }))).status,
    ).toBe(403);
  });
});

describe("groups/[id] GET/PATCH/DELETE", () => {
  it("GET 200 own-org; 404 foreign", async () => {
    accessGetter.mockResolvedValue(orgAdmin(["admin.groups.read"]));
    expect((await byId.GET(req(`groups/${GROUP}`), groupCtx)).status).toBe(200);
    state.group = { ...state.group!, organization_id: ORG_B };
    expect((await byId.GET(req(`groups/${GROUP}`), groupCtx)).status).toBe(404);
  });

  it("PATCH 200 own-org; 404 foreign", async () => {
    accessGetter.mockResolvedValue(orgAdmin(["admin.groups.update"]));
    expect(
      (
        await byId.PATCH(
          req(`groups/${GROUP}`, { method: "PATCH", body: { name: "Renamed" } }),
          groupCtx,
        )
      ).status,
    ).toBe(200);
    state.group = { ...state.group!, organization_id: ORG_B };
    expect(
      (
        await byId.PATCH(
          req(`groups/${GROUP}`, { method: "PATCH", body: { name: "Renamed" } }),
          groupCtx,
        )
      ).status,
    ).toBe(404);
  });

  it("DELETE 200 own-org; 404 foreign", async () => {
    accessGetter.mockResolvedValue(orgAdmin(["admin.groups.delete"]));
    expect((await byId.DELETE(req(`groups/${GROUP}`, { method: "DELETE" }), groupCtx)).status).toBe(
      200,
    );
    state.group = { ...state.group!, organization_id: ORG_B };
    expect((await byId.DELETE(req(`groups/${GROUP}`, { method: "DELETE" }), groupCtx)).status).toBe(
      404,
    );
  });
});

/**
 * F-39: the group's content ETag. GET answers it; a PATCH naming another tag
 * in `If-Match` is 412 and writes nothing (the compare-and-swap under the row
 * lock is pinned against Postgres in tests/db/record-etag.db.test.ts).
 */
describe("groups/[id] ETag + If-Match (F-39)", () => {
  const rename = (headers?: Record<string, string>) =>
    byId.PATCH(
      req(`groups/${GROUP}`, { method: "PATCH", body: { name: "Renamed" }, headers }),
      groupCtx,
    );
  const current = () => groupEtag(state.group as Parameters<typeof groupEtag>[0]);

  it("GET answers the group's ETag", async () => {
    accessGetter.mockResolvedValue(orgAdmin(["admin.groups.read"]));
    const res = await byId.GET(req(`groups/${GROUP}`), groupCtx);
    expect(res.status).toBe(200);
    expect(res.headers.get("etag")).toBe(current());
  });

  it("PATCH with the current tag, with `*` or without one is applied and answers the new tag", async () => {
    accessGetter.mockResolvedValue(orgAdmin(["admin.groups.update"]));
    for (const headers of [{ "if-match": current() }, { "if-match": "*" }, undefined]) {
      const res = await rename(headers);
      expect(res.status).toBe(200);
      expect(res.headers.get("etag")).toBe(current());
    }
  });

  it("PATCH with a stale tag is 412 precondition_failed, carrying the current tag, and audits no update", async () => {
    accessGetter.mockResolvedValue(orgAdmin(["admin.groups.update"]));
    const res = await rename({ "if-match": 'W/"stale"' });
    expect(res.status).toBe(412);
    expect(await res.json()).toMatchObject({ error: "precondition_failed" });
    expect(res.headers.get("etag")).toBe(current());
    expect(auditMock).not.toHaveBeenCalled();
  });
});

/**
 * F-38: `PATCH groups/[id]/roles` is the Roles editor's ONE save: every guard
 * runs on both sides before its transaction writes anything. (That a refusal
 * leaves the group as it was, against Postgres: tests/db/dual-list-patch.db.test.ts.)
 */
describe("PATCH groups/[id]/roles — one atomic save (F-38)", () => {
  const ROLE_2 = "44444444-4444-4444-8444-444444444444";
  const patch = (body: unknown) =>
    roles.PATCH(req(`groups/${GROUP}/roles`, { method: "PATCH", body }), groupCtx);

  it("applies both sides, audits the applied delta, and answers the spec's shape", async () => {
    state.roles = [{ id: ROLE_2, organization_id: ORG_A }];
    state.groupRolesInserted = [{ role_id: ROLE_2 }];
    state.groupRolesDeleted = [{ role_id: ROLE }];
    accessGetter.mockResolvedValue(orgAdmin(["admin.groups.assign"]));

    const res = await patch({ add: [ROLE_2], remove: [ROLE] });

    expect(res.status).toBe(200);
    expect(state.insertedValues).toHaveLength(1);
    expect(deletedTables).toEqual(["app_group_roles"]);
    expect(auditMock).toHaveBeenCalledTimes(1);
    expect(auditMock).toHaveBeenCalledWith(
      "admin.group.roles_changed",
      "success",
      expect.objectContaining({
        organizationId: ORG_A,
        metadata: { groupId: GROUP, key: "marketing", added: [ROLE_2], removed: [ROLE] },
      }),
    );
    await expectResponseMatchesSpec(res, "admin", "patch", "/groups/{id}/roles");
  });

  it("an add-only or remove-only save issues only that write", async () => {
    accessGetter.mockResolvedValue(orgAdmin(["admin.groups.assign"]));
    expect((await patch({ add: [ROLE] })).status).toBe(200);
    expect(state.insertedValues).toHaveLength(1);
    expect(deletedTables).toEqual([]);

    state.insertedValues = [];
    expect((await patch({ remove: [ROLE] })).status).toBe(200);
    expect(state.insertedValues).toEqual([]);
    expect(deletedTables).toEqual(["app_group_roles"]);
  });

  it("404 role_not_found when a role to add is another org's, and nothing is removed", async () => {
    state.roles = [{ id: ROLE_2, organization_id: ORG_B }];
    accessGetter.mockResolvedValue(orgAdmin(["admin.groups.assign"]));

    const res = await patch({ add: [ROLE_2], remove: [ROLE] });

    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ error: "role_not_found" });
    expect(state.insertedValues).toEqual([]);
    expect(deletedTables).toEqual([]);
  });

  it.each([
    ["add", "group_roles_add"],
    ["remove", "group_roles_remove"],
  ] as const)(
    "403 when the role to %s confers a permission the org admin lacks, and nothing is written",
    async (side, action) => {
      state.conferredPermKeys = [{ key: "admin.users.delete" }];
      accessGetter.mockResolvedValue(orgAdmin(["admin.groups.assign"]));

      const res = await patch({ [side]: [ROLE] });

      expect(res.status).toBe(403);
      expect(state.insertedValues).toEqual([]);
      expect(deletedTables).toEqual([]);
      expectConferralDenied({
        metadata: expect.objectContaining({ action, unheldPermissions: ["admin.users.delete"] }),
      });
    },
  );

  it("a SUPERADMIN is not gated by the conferral test", async () => {
    state.conferredPermKeys = [{ key: "superuser" }];
    accessGetter.mockResolvedValue(superadmin(["admin.groups.assign"]));
    expect((await patch({ add: [ROLE], remove: [ROLE_2] })).status).toBe(200);
  });

  it.each([
    ["an empty body", {}],
    ["a role on both sides", { add: [ROLE], remove: [ROLE] }],
    ["a non-UUID id", { add: ["not-a-uuid-at-all-but-36-characters!"] }],
    ["the POST/DELETE body shape", { roleIds: [ROLE] }],
  ])("400 invalid_body for %s", async (_label, body) => {
    accessGetter.mockResolvedValue(orgAdmin(["admin.groups.assign"]));
    const res = await patch(body);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "invalid_body" });
  });

  it("400 for a body that is not JSON and for a malformed group id; 404 for a foreign group", async () => {
    accessGetter.mockResolvedValue(orgAdmin(["admin.groups.assign"]));
    const notJson = {
      ...req(`groups/${GROUP}/roles`, { method: "PATCH" }),
      json: async () => {
        throw new SyntaxError("not json");
      },
    } as unknown as NextRequest;
    expect((await roles.PATCH(notJson, groupCtx)).status).toBe(400);
    const badId = { params: Promise.resolve({ id: "not-a-uuid" }) };
    expect(
      (await roles.PATCH(req("groups/x/roles", { method: "PATCH", body: { add: [ROLE] } }), badId))
        .status,
    ).toBe(400);
    state.group = { ...state.group!, organization_id: ORG_B };
    expect((await patch({ add: [ROLE] })).status).toBe(404);
  });
});

describe("groups/[id]/roles — same-org + superuser guards", () => {
  const body = { roleIds: [ROLE] };
  it("attaches an own-org role (200)", async () => {
    accessGetter.mockResolvedValue(orgAdmin(["admin.groups.assign"]));
    expect(
      (await roles.POST(req(`groups/${GROUP}/roles`, { method: "POST", body }), groupCtx)).status,
    ).toBe(200);
  });

  it("404 when a role belongs to another org (cannot bundle foreign/global roles)", async () => {
    state.roles = [{ id: ROLE, organization_id: ORG_B }];
    accessGetter.mockResolvedValue(orgAdmin(["admin.groups.assign"]));
    expect(
      (await roles.POST(req(`groups/${GROUP}/roles`, { method: "POST", body }), groupCtx)).status,
    ).toBe(404);
  });

  it("404 when a role is GLOBAL (organization_id null)", async () => {
    state.roles = [{ id: ROLE, organization_id: null }];
    accessGetter.mockResolvedValue(orgAdmin(["admin.groups.assign"]));
    expect(
      (await roles.POST(req(`groups/${GROUP}/roles`, { method: "POST", body }), groupCtx)).status,
    ).toBe(404);
  });

  it("403 when a non-superadmin bundles a role granting `superuser`, audited (F-58)", async () => {
    state.conferredPermKeys = [{ key: "superuser" }];
    accessGetter.mockResolvedValue(orgAdmin(["admin.groups.assign"]));
    expect(
      (await roles.POST(req(`groups/${GROUP}/roles`, { method: "POST", body }), groupCtx)).status,
    ).toBe(403);
    expect(state.insertedValues).toEqual([]);
    expectConferralDenied({
      appUserId: null,
      metadata: {
        action: "group_roles_add",
        groupId: GROUP,
        key: "marketing",
        requestedRoleIds: [ROLE],
        requestedRoleCount: 1,
        unheldPermissions: ["superuser"],
      },
    });
  });

  it("403 when a non-superadmin bundles a role conferring a permission they lack (AUTHZ-3)", async () => {
    state.conferredPermKeys = [{ key: "admin.users.delete" }];
    accessGetter.mockResolvedValue(orgAdmin(["admin.groups.assign"]));
    expect(
      (await roles.POST(req(`groups/${GROUP}/roles`, { method: "POST", body }), groupCtx)).status,
    ).toBe(403);
    expectConferralDenied({
      metadata: expect.objectContaining({
        action: "group_roles_add",
        unheldPermissions: ["admin.users.delete"],
      }),
    });
  });

  it("200 when the bundled role's permissions are a subset the actor holds (AUTHZ-3)", async () => {
    state.conferredPermKeys = [{ key: "admin.users.read" }];
    accessGetter.mockResolvedValue(orgAdmin(["admin.groups.assign", "admin.users.read"]));
    expect(
      (await roles.POST(req(`groups/${GROUP}/roles`, { method: "POST", body }), groupCtx)).status,
    ).toBe(200);
  });

  it("SUPERADMIN MAY bundle a `superuser`-granting role (200)", async () => {
    state.conferredPermKeys = [{ key: "superuser" }];
    accessGetter.mockResolvedValue(superadmin(["admin.groups.assign"]));
    expect(
      (await roles.POST(req(`groups/${GROUP}/roles`, { method: "POST", body }), groupCtx)).status,
    ).toBe(200);
  });

  it("404 for a foreign group", async () => {
    state.group = { ...state.group!, organization_id: ORG_B };
    accessGetter.mockResolvedValue(orgAdmin(["admin.groups.assign"]));
    expect(
      (await roles.POST(req(`groups/${GROUP}/roles`, { method: "POST", body }), groupCtx)).status,
    ).toBe(404);
  });
});

/**
 * F-38: `admin.group.roles_changed` records the rows the write's `RETURNING`
 * reported. POST used to record the requested `roleIds` (an already-bundled
 * role logged as added again) and DELETE the raw body (duplicates, and roles
 * the group never bundled, logged as removed). The real Postgres semantics are
 * pinned in tests/db/dual-list-audit-delta.db.test.ts.
 */
describe("groups/[id]/roles — audit records the applied delta (F-38)", () => {
  const ROLE_2 = "44444444-4444-4444-8444-444444444444";

  function changedMetadata(): Record<string, unknown> {
    const call = auditMock.mock.calls.find((c) => c[0] === "admin.group.roles_changed");
    expect(call, "an admin.group.roles_changed row").toBeDefined();
    return (call![2] as { metadata: Record<string, unknown> }).metadata;
  }

  it("POST audits only the roles the insert created, not an already-bundled one", async () => {
    state.roles = [
      { id: ROLE, organization_id: ORG_A },
      { id: ROLE_2, organization_id: ORG_A },
    ];
    state.groupRolesInserted = [{ role_id: ROLE_2 }]; // ROLE was already bundled
    accessGetter.mockResolvedValue(orgAdmin(["admin.groups.assign"]));
    const res = await roles.POST(
      req(`groups/${GROUP}/roles`, { method: "POST", body: { roleIds: [ROLE, ROLE_2] } }),
      groupCtx,
    );
    expect(res.status).toBe(200);
    expect(changedMetadata()).toEqual({ groupId: GROUP, key: "marketing", added: [ROLE_2] });
  });

  it("DELETE audits only the roles the delete removed — no duplicates, no never-bundled role", async () => {
    state.groupRolesDeleted = [{ role_id: ROLE }]; // ROLE_2 was never bundled
    accessGetter.mockResolvedValue(orgAdmin(["admin.groups.assign"]));
    const res = await roles.DELETE(
      req(`groups/${GROUP}/roles`, {
        method: "DELETE",
        body: { roleIds: [ROLE, ROLE, ROLE_2] },
      }),
      groupCtx,
    );
    expect(res.status).toBe(200);
    expect(changedMetadata()).toEqual({ groupId: GROUP, key: "marketing", removed: [ROLE] });
  });

  it("a request that changes nothing is still audited, with an empty delta", async () => {
    accessGetter.mockResolvedValue(orgAdmin(["admin.groups.assign"]));
    const res = await roles.DELETE(
      req(`groups/${GROUP}/roles`, { method: "DELETE", body: { roleIds: [ROLE_2] } }),
      groupCtx,
    );
    expect(res.status).toBe(200);
    expect(changedMetadata()).toMatchObject({ removed: [] });
  });
});

describe("groups/[id]/members — org-membership constraint", () => {
  it("adds an eligible org member (200)", async () => {
    accessGetter.mockResolvedValue(orgAdmin(["admin.groups.assign"]));
    const res = await members.POST(
      req(`groups/${GROUP}/members`, { method: "POST", body: { appUserIds: [USER] } }),
      groupCtx,
    );
    expect(res.status).toBe(200);
  });

  it("404 when no requested user is an active member of the group's org", async () => {
    state.eligibleMembers = []; // cross-org ids → none eligible
    accessGetter.mockResolvedValue(orgAdmin(["admin.groups.assign"]));
    const res = await members.POST(
      req(`groups/${GROUP}/members`, { method: "POST", body: { appUserIds: [USER] } }),
      groupCtx,
    );
    expect(res.status).toBe(404);
  });

  it("403 when the group confers a permission the actor lacks (AUTHZ-3 membership)", async () => {
    state.conferredPermKeys = [{ key: "admin.users.delete" }];
    accessGetter.mockResolvedValue(orgAdmin(["admin.groups.assign"]));
    const res = await members.POST(
      req(`groups/${GROUP}/members`, { method: "POST", body: { appUserIds: [USER] } }),
      groupCtx,
    );
    expect(res.status).toBe(403);
    expectConferralDenied({
      metadata: expect.objectContaining({
        action: "group_members_add",
        unheldPermissions: ["admin.users.delete"],
      }),
    });
  });

  it("403 when the group confers `superuser` to a non-superadmin, audited with who was named (F-58)", async () => {
    state.conferredPermKeys = [{ key: "superuser" }];
    accessGetter.mockResolvedValue(orgAdmin(["admin.groups.assign"]));
    const res = await members.POST(
      req(`groups/${GROUP}/members`, { method: "POST", body: { appUserIds: [USER] } }),
      groupCtx,
    );
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual(
      expect.objectContaining({ error: "forbidden", message: "errors.forbidden" }),
    );
    expect(state.insertedValues).toEqual([]);
    expectConferralDenied({
      appUserId: null,
      metadata: {
        action: "group_members_add",
        groupId: GROUP,
        key: "marketing",
        requestedAppUserIds: [USER],
        requestedAppUserCount: 1,
        unheldPermissions: ["superuser"],
      },
    });
  });

  it("200 when the group's conferred permissions are a subset the actor holds", async () => {
    state.conferredPermKeys = [{ key: "admin.users.read" }];
    accessGetter.mockResolvedValue(orgAdmin(["admin.groups.assign", "admin.users.read"]));
    const res = await members.POST(
      req(`groups/${GROUP}/members`, { method: "POST", body: { appUserIds: [USER] } }),
      groupCtx,
    );
    expect(res.status).toBe(200);
  });

  it("SUPERADMIN MAY add members to a `superuser`-conferring group (200)", async () => {
    state.conferredPermKeys = [{ key: "superuser" }];
    accessGetter.mockResolvedValue(superadmin(["admin.groups.assign"]));
    const res = await members.POST(
      req(`groups/${GROUP}/members`, { method: "POST", body: { appUserIds: [USER] } }),
      groupCtx,
    );
    expect(res.status).toBe(200);
  });

  it("404 for a foreign group", async () => {
    state.group = { ...state.group!, organization_id: ORG_B };
    accessGetter.mockResolvedValue(orgAdmin(["admin.groups.read"]));
    expect((await members.GET(req(`groups/${GROUP}/members`), groupCtx)).status).toBe(404);
  });
});

describe("groups/[id] body-id validation (review #70)", () => {
  // A body id is used verbatim in `where(... "in", ids)` against a `uuid`
  // column, so anything that is not UUID-shaped reaches Postgres as a 22P02
  // and surfaces as an opaque 500. Every one of these must be a 400 instead.
  const badRoleIds = ["not-a-uuid", "", "------------------------------------"];
  for (const bad of badRoleIds) {
    it(`roles POST rejects ${JSON.stringify(bad)} with 400`, async () => {
      accessGetter.mockResolvedValue(orgAdmin(["admin.groups.assign"]));
      const res = await roles.POST(
        req(`groups/${GROUP}/roles`, { method: "POST", body: { roleIds: [bad] } }),
        groupCtx,
      );
      expect(res.status).toBe(400);
    });
    it(`roles DELETE rejects ${JSON.stringify(bad)} with 400`, async () => {
      accessGetter.mockResolvedValue(orgAdmin(["admin.groups.assign"]));
      const res = await roles.DELETE(
        req(`groups/${GROUP}/roles`, { method: "DELETE", body: { roleIds: [bad] } }),
        groupCtx,
      );
      expect(res.status).toBe(400);
    });
  }

  // The old members schema was /^[0-9a-f-]{36}$/i — 36 hyphens passed it.
  it("members POST rejects a 36-character non-UUID with 400", async () => {
    accessGetter.mockResolvedValue(orgAdmin(["admin.groups.assign"]));
    const res = await members.POST(
      req(`groups/${GROUP}/members`, {
        method: "POST",
        body: { appUserIds: ["------------------------------------"] },
      }),
      groupCtx,
    );
    expect(res.status).toBe(400);
  });

  it("members DELETE rejects a 36-character non-UUID with 400", async () => {
    accessGetter.mockResolvedValue(orgAdmin(["admin.groups.assign"]));
    const res = await members.DELETE(
      req(`groups/${GROUP}/members`, {
        method: "DELETE",
        body: { appUserIds: ["------------------------------------"] },
      }),
      groupCtx,
    );
    expect(res.status).toBe(400);
  });

  // The DB returns one row per DISTINCT id, so the pre-#70 length compare
  // turned a duplicated (but real) role id into a false role_not_found 404.
  it("roles POST accepts a duplicated role id (no false 404), inserts and audits it once", async () => {
    state.groupRolesInserted = [{ role_id: ROLE }];
    accessGetter.mockResolvedValue(orgAdmin(["admin.groups.assign"]));
    const res = await roles.POST(
      req(`groups/${GROUP}/roles`, { method: "POST", body: { roleIds: [ROLE, ROLE] } }),
      groupCtx,
    );
    expect(res.status).toBe(200);
    expect(state.insertedValues).toEqual([
      [{ group_id: GROUP, role_id: ROLE, organization_id: ORG_A }],
    ]);
    expect(auditMock).toHaveBeenCalledWith(
      "admin.group.roles_changed",
      "success",
      expect.objectContaining({ metadata: expect.objectContaining({ added: [ROLE] }) }),
    );
  });
});

describe("users/[id]/groups", () => {
  it("GET 200 (scoped to the actor's org)", async () => {
    accessGetter.mockResolvedValue(orgAdmin(["admin.groups.read"]));
    expect((await userGroups.GET(req(`users/${USER}/groups`), userCtx)).status).toBe(200);
  });

  it("POST 201 adds the user to an own-org group they belong to", async () => {
    accessGetter.mockResolvedValue(orgAdmin(["admin.groups.assign"]));
    const res = await userGroups.POST(
      req(`users/${USER}/groups`, { method: "POST", body: { groupId: GROUP } }),
      userCtx,
    );
    expect(res.status).toBe(201);
  });

  it("POST 404 for a foreign-org group", async () => {
    state.group = { ...state.group!, organization_id: ORG_B };
    accessGetter.mockResolvedValue(orgAdmin(["admin.groups.assign"]));
    const res = await userGroups.POST(
      req(`users/${USER}/groups`, { method: "POST", body: { groupId: GROUP } }),
      userCtx,
    );
    expect(res.status).toBe(404);
  });

  it("POST 404 when the user is not a member of the group's org", async () => {
    state.membership = undefined;
    state.eligibleMembers = []; // grantEligibleUserIds → none
    accessGetter.mockResolvedValue(orgAdmin(["admin.groups.assign"]));
    const res = await userGroups.POST(
      req(`users/${USER}/groups`, { method: "POST", body: { groupId: GROUP } }),
      userCtx,
    );
    expect(res.status).toBe(404);
  });

  it("POST 404 when the user's membership in the group's org is not ACTIVE, as on the group page (F-154)", async () => {
    // A pending, blocked or suspended membership: the row exists, so the old
    // any-status check admitted the add that `groups/[id]/members` refused.
    state.membership = { id: "m-1" };
    state.eligibleMembers = [];
    accessGetter.mockResolvedValue(orgAdmin(["admin.groups.assign"]));
    const res = await userGroups.POST(
      req(`users/${USER}/groups`, { method: "POST", body: { groupId: GROUP } }),
      userCtx,
    );
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ error: "user_not_found" });
    expect(state.insertedValues).toEqual([]);
  });

  it("POST 403 when the group confers a permission the actor lacks (AUTHZ-3 — self-escalation)", async () => {
    state.conferredPermKeys = [{ key: "admin.users.delete" }];
    accessGetter.mockResolvedValue(orgAdmin(["admin.groups.assign"]));
    const res = await userGroups.POST(
      req(`users/${USER}/groups`, { method: "POST", body: { groupId: GROUP } }),
      userCtx,
    );
    expect(res.status).toBe(403);
    expect(state.insertedValues).toEqual([]);
    // The user-centric twin names the user it resolved (F-58).
    expectConferralDenied({
      appUserId: "u-target",
      email: "t@x.com",
      metadata: {
        action: "group_members_add",
        groupId: GROUP,
        key: "marketing",
        unheldPermissions: ["admin.users.delete"],
      },
    });
  });

  it("POST 201 when the group's conferred permissions are a subset the actor holds", async () => {
    state.conferredPermKeys = [{ key: "admin.users.read" }];
    accessGetter.mockResolvedValue(orgAdmin(["admin.groups.assign", "admin.users.read"]));
    const res = await userGroups.POST(
      req(`users/${USER}/groups`, { method: "POST", body: { groupId: GROUP } }),
      userCtx,
    );
    expect(res.status).toBe(201);
  });

  it("SUPERADMIN bypasses the conferral guard (201) even for a `superuser` group", async () => {
    state.conferredPermKeys = [{ key: "superuser" }];
    accessGetter.mockResolvedValue(superadmin(["admin.groups.assign"]));
    const res = await userGroups.POST(
      req(`users/${USER}/groups`, { method: "POST", body: { groupId: GROUP } }),
      userCtx,
    );
    expect(res.status).toBe(201);
  });
});

/**
 * REVOKE-1 (review #444) — group REVOCATION is bounded by the same AUTHZ-3
 * subset test as the grant.
 *
 * The conferral guard was applied only to the three POSTs above, so the grant
 * side and the revoke side disagreed about who is trusted with a group: an
 * admin holding nothing but `admin.groups.assign` could not BUILD a group
 * carrying authority they lack, but could dismantle one with a single DELETE —
 * and AUTHZ-3 then forbade them from putting it back. On a deployment that
 * models administrative authority as a group, that is a one-request,
 * unrecoverable lockout, one route over from the four the branch already
 * closed. Each DELETE is checked against what the removal destroys:
 * `permissionKeysForRoles` for the role detach, `permissionKeysForGroup` for
 * both membership removals and for deleting the group itself.
 *
 * F-11: `DELETE /groups/[id]` was the one group revocation left out. Its
 * cascade takes every bundled role from every member at once, so an admin
 * holding only `admin.groups.delete` could do in one request what the two
 * guarded DELETEs refuse piecemeal.
 */
describe("group revocation carries the conferral guard (REVOKE-1)", () => {
  const rolesBody = { roleIds: [ROLE] };
  const membersBody = { appUserIds: [USER] };

  it("roles DELETE → 403 when the detached role confers `superuser`, audited (F-58)", async () => {
    state.conferredPermKeys = [{ key: "superuser" }];
    accessGetter.mockResolvedValue(orgAdmin(["admin.groups.assign"]));
    const res = await roles.DELETE(
      req(`groups/${GROUP}/roles`, { method: "DELETE", body: rolesBody }),
      groupCtx,
    );
    expect(res.status).toBe(403);
    expect(deletedTables).toEqual([]);
    expectConferralDenied({
      metadata: {
        action: "group_roles_remove",
        groupId: GROUP,
        key: "marketing",
        requestedRoleIds: [ROLE],
        requestedRoleCount: 1,
        unheldPermissions: ["superuser"],
      },
    });
  });

  it("roles DELETE → 403 when the detached role confers a permission the actor lacks", async () => {
    state.conferredPermKeys = [{ key: "admin.users.delete" }];
    accessGetter.mockResolvedValue(orgAdmin(["admin.groups.assign"]));
    const res = await roles.DELETE(
      req(`groups/${GROUP}/roles`, { method: "DELETE", body: rolesBody }),
      groupCtx,
    );
    expect(res.status).toBe(403);
  });

  it("roles DELETE → 200 when the removed permissions are a subset the actor holds", async () => {
    state.conferredPermKeys = [{ key: "admin.users.read" }];
    accessGetter.mockResolvedValue(orgAdmin(["admin.groups.assign", "admin.users.read"]));
    const res = await roles.DELETE(
      req(`groups/${GROUP}/roles`, { method: "DELETE", body: rolesBody }),
      groupCtx,
    );
    expect(res.status).toBe(200);
  });

  it("roles DELETE → SUPERADMIN may still detach a `superuser`-granting role (200)", async () => {
    state.conferredPermKeys = [{ key: "superuser" }];
    accessGetter.mockResolvedValue(superadmin(["admin.groups.assign"]));
    const res = await roles.DELETE(
      req(`groups/${GROUP}/roles`, { method: "DELETE", body: rolesBody }),
      groupCtx,
    );
    expect(res.status).toBe(200);
  });

  it("members DELETE → 403 when the group confers a permission the actor lacks, audited (F-58)", async () => {
    state.conferredPermKeys = [{ key: "admin.users.delete" }];
    accessGetter.mockResolvedValue(orgAdmin(["admin.groups.assign"]));
    const res = await members.DELETE(
      req(`groups/${GROUP}/members`, { method: "DELETE", body: membersBody }),
      groupCtx,
    );
    expect(res.status).toBe(403);
    expect(deletedTables).toEqual([]);
    expectConferralDenied({
      metadata: {
        action: "group_members_remove",
        groupId: GROUP,
        key: "marketing",
        requestedAppUserIds: [USER],
        requestedAppUserCount: 1,
        unheldPermissions: ["admin.users.delete"],
      },
    });
  });

  it("members DELETE → 200 for a subset group, and SUPERADMIN is never gated", async () => {
    state.conferredPermKeys = [{ key: "admin.users.read" }];
    accessGetter.mockResolvedValue(orgAdmin(["admin.groups.assign", "admin.users.read"]));
    expect(
      (
        await members.DELETE(
          req(`groups/${GROUP}/members`, { method: "DELETE", body: membersBody }),
          groupCtx,
        )
      ).status,
    ).toBe(200);

    state.conferredPermKeys = [{ key: "superuser" }];
    accessGetter.mockResolvedValue(superadmin(["admin.groups.assign"]));
    expect(
      (
        await members.DELETE(
          req(`groups/${GROUP}/members`, { method: "DELETE", body: membersBody }),
          groupCtx,
        )
      ).status,
    ).toBe(200);
  });

  it("users/[id]/groups DELETE → 403 when the group confers a permission the actor lacks, audited (F-58)", async () => {
    state.conferredPermKeys = [{ key: "admin.users.delete" }];
    accessGetter.mockResolvedValue(orgAdmin(["admin.groups.assign"]));
    const res = await userGroups.DELETE(
      req(`users/${USER}/groups`, { method: "DELETE", body: { groupId: GROUP } }),
      userCtx,
    );
    expect(res.status).toBe(403);
    expect(deletedTables).toEqual([]);
    expectConferralDenied({
      appUserId: "u-target",
      email: "t@x.com",
      metadata: {
        action: "group_members_remove",
        groupId: GROUP,
        key: "marketing",
        unheldPermissions: ["admin.users.delete"],
      },
    });
  });

  it("group DELETE → 403 when the group confers a permission the actor lacks, deletes nothing, and audits the denial (F-11)", async () => {
    state.conferredPermKeys = [{ key: "admin.users.read" }, { key: "admin.users.delete" }];
    accessGetter.mockResolvedValue(orgAdmin(["admin.groups.delete", "admin.users.read"]));
    const res = await byId.DELETE(req(`groups/${GROUP}`, { method: "DELETE" }), groupCtx);
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toBe("forbidden");
    expect(deletedTables).toEqual([]);
    expect(auditMock).toHaveBeenCalledWith(
      "admin.group.delete_denied",
      "denied",
      expect.objectContaining({
        organizationId: ORG_A,
        reason: "unheld_permissions",
        metadata: expect.objectContaining({
          groupId: GROUP,
          key: "marketing",
          // Only what the actor could not confer, not the whole bundle.
          unheldPermissions: ["admin.users.delete"],
        }),
      }),
    );
    expect(auditMock).not.toHaveBeenCalledWith(
      "admin.group.deleted",
      expect.anything(),
      expect.anything(),
    );
  });

  it("group DELETE → 403 when the group confers `superuser` (F-11)", async () => {
    state.conferredPermKeys = [{ key: "superuser" }];
    accessGetter.mockResolvedValue(orgAdmin(["admin.groups.delete"]));
    const res = await byId.DELETE(req(`groups/${GROUP}`, { method: "DELETE" }), groupCtx);
    expect(res.status).toBe(403);
    expect(deletedTables).toEqual([]);
  });

  it("group DELETE → 200 for a subset group, and SUPERADMIN is never gated (F-11)", async () => {
    state.conferredPermKeys = [{ key: "admin.users.read" }];
    accessGetter.mockResolvedValue(orgAdmin(["admin.groups.delete", "admin.users.read"]));
    expect((await byId.DELETE(req(`groups/${GROUP}`, { method: "DELETE" }), groupCtx)).status).toBe(
      200,
    );
    expect(deletedTables).toEqual(["app_groups"]);

    deletedTables.length = 0;
    // The SUPERADMIN fast-path, not the subset test, must be what lets this
    // through: the group confers a CUSTOM key (POST /permissions can mint one)
    // that the superadmin does not literally hold, as getUserAccessContext
    // expands a superadmin only to the static admin catalog. Without the
    // fast-path this is a 403.
    state.conferredPermKeys = [{ key: "crm.deals.write" }];
    accessGetter.mockResolvedValue(superadmin(["admin.groups.delete"]));
    expect((await byId.DELETE(req(`groups/${GROUP}`, { method: "DELETE" }), groupCtx)).status).toBe(
      200,
    );
    expect(deletedTables).toEqual(["app_groups"]);
    expect(auditMock).toHaveBeenCalledWith(
      "admin.group.deleted",
      "success",
      expect.objectContaining({ organizationId: ORG_A }),
    );
    expect(auditMock).not.toHaveBeenCalledWith(
      "admin.group.delete_denied",
      expect.anything(),
      expect.anything(),
    );
  });

  it("group DELETE → a foreign group stays 404 even when it confers `superuser` (no existence leak)", async () => {
    state.group = { ...state.group!, organization_id: ORG_B };
    state.conferredPermKeys = [{ key: "superuser" }];
    accessGetter.mockResolvedValue(orgAdmin(["admin.groups.delete"]));
    const res = await byId.DELETE(req(`groups/${GROUP}`, { method: "DELETE" }), groupCtx);
    expect(res.status).toBe(404);
    expect(deletedTables).toEqual([]);
    expect(auditMock).not.toHaveBeenCalledWith(
      "admin.group.delete_denied",
      expect.anything(),
      expect.anything(),
    );
  });

  it("users/[id]/groups DELETE → 200 for a subset group, and SUPERADMIN is never gated", async () => {
    state.conferredPermKeys = [{ key: "admin.users.read" }];
    accessGetter.mockResolvedValue(orgAdmin(["admin.groups.assign", "admin.users.read"]));
    expect(
      (
        await userGroups.DELETE(
          req(`users/${USER}/groups`, { method: "DELETE", body: { groupId: GROUP } }),
          userCtx,
        )
      ).status,
    ).toBe(200);

    state.conferredPermKeys = [{ key: "superuser" }];
    accessGetter.mockResolvedValue(superadmin(["admin.groups.assign"]));
    expect(
      (
        await userGroups.DELETE(
          req(`users/${USER}/groups`, { method: "DELETE", body: { groupId: GROUP } }),
          userCtx,
        )
      ).status,
    ).toBe(200);
  });
});

/**
 * F-58 / F-15: a refusal row goes into an append-only table on a request the
 * caller composed, and these bodies take up to 500 ids. The row records the
 * first `REFUSAL_LIST_MAX` (20) distinct ids the body named and the distinct
 * count, so one refused request cannot park kilobytes of ids.
 */
describe("a conferral refusal records a bounded slice of the ids the body named", () => {
  /** 499 distinct well-formed ids, then the first again: 500 entries. */
  const distinctIds = Array.from(
    { length: 499 },
    (_, i) => `${i.toString(16).padStart(8, "0")}-0000-4000-8000-000000000000`,
  );
  const body = [...distinctIds, distinctIds[0]!];

  function refusalMetadata(): Record<string, unknown> {
    expect(auditMock).toHaveBeenCalledTimes(1);
    const row = auditMock.mock.calls[0]![0] as { eventType: string; metadata: object };
    expect(row.eventType).toBe("admin.permission.conferral_denied");
    // A 500-id body recorded whole was about 19 KB.
    expect(JSON.stringify(row.metadata).length).toBeLessThan(1_500);
    return row.metadata as Record<string, unknown>;
  }

  it.each(["POST", "DELETE"] as const)("members %s", async (method) => {
    state.conferredPermKeys = [{ key: "superuser" }];
    accessGetter.mockResolvedValue(orgAdmin(["admin.groups.assign"]));
    const res = await members[method](
      req(`groups/${GROUP}/members`, { method, body: { appUserIds: body } }),
      groupCtx,
    );
    expect(res.status).toBe(403);
    expect(refusalMetadata()).toMatchObject({
      requestedAppUserIds: distinctIds.slice(0, 20),
      requestedAppUserCount: 499,
    });
  });

  it.each(["POST", "DELETE"] as const)("roles %s", async (method) => {
    // POST bundles only same-org roles that exist, so every id is one.
    state.roles = distinctIds.map((id) => ({ id, organization_id: ORG_A }));
    state.conferredPermKeys = [{ key: "superuser" }];
    accessGetter.mockResolvedValue(orgAdmin(["admin.groups.assign"]));
    const res = await roles[method](
      req(`groups/${GROUP}/roles`, { method, body: { roleIds: body } }),
      groupCtx,
    );
    expect(res.status).toBe(403);
    expect(refusalMetadata()).toMatchObject({
      requestedRoleIds: distinctIds.slice(0, 20),
      requestedRoleCount: 499,
    });
  });
});

describe("ADR-0003: no group bundles a Voice operator role", () => {
  const operatorRole = () => {
    state.conferredPermKeys = [{ key: "voice.ops.manage", role_id: ROLE }];
    accessGetter.mockResolvedValue(superadmin(["admin.groups.assign"]));
  };
  const expectRefusal = () =>
    expect(auditMock).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: "admin.permission.conferral_denied",
        outcome: "denied",
        organizationId: ORG_A,
        reason: "voice_operator_key_placement",
        metadata: expect.objectContaining({
          action: "group_roles_add",
          roleIds: [ROLE],
          problem: "voice_operator_role_in_group",
        }),
      }),
    );

  it("POST 403 even for a SUPERADMIN cookie session", async () => {
    operatorRole();
    const res = await roles.POST(
      req(`groups/${GROUP}/roles`, { method: "POST", body: { roleIds: [ROLE] } }),
      groupCtx,
    );
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ reason: "voice_operator_role_in_group" });
    expectRefusal();
    expect(state.insertedValues).toEqual([]);
  });

  it("PATCH 403 when `add` names one, even for a SUPERADMIN cookie session", async () => {
    operatorRole();
    const res = await roles.PATCH(
      req(`groups/${GROUP}/roles`, { method: "PATCH", body: { add: [ROLE], remove: [] } }),
      groupCtx,
    );
    expect(res.status).toBe(403);
    expectRefusal();
    expect(state.insertedValues).toEqual([]);
  });

  it("an org admin holding the operator key cannot bundle it either (AUTHZ-3)", async () => {
    state.conferredPermKeys = [{ key: "voice.ops.read", role_id: ROLE }];
    accessGetter.mockResolvedValue(orgAdmin(["admin.groups.assign", "voice.ops.read"]));
    const res = await roles.POST(
      req(`groups/${GROUP}/roles`, { method: "POST", body: { roleIds: [ROLE] } }),
      groupCtx,
    );
    expect(res.status).toBe(403);
    expect(auditMock).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: "unheld_permissions",
        metadata: expect.objectContaining({ unheldPermissions: ["voice.ops.read"] }),
      }),
    );
  });
});
