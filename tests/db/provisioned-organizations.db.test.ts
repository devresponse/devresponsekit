import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { sql } from "kysely";
import { db, pgPool } from "@/db/database";
import {
  provisionOrganization,
  type OrganizationState,
} from "@/lib/provisioning/organizations.server";
import { PROVISIONED_ROLES } from "@/lib/provisioning/roles";
import { ORGANIZATION_PROVISION_SCOPE } from "@/lib/provisioning/scope";
import { activePlatformClientExists } from "@/lib/voice/platform-client.server";

/**
 * DB-BACKED tests for organizations that an application makes (ADR-0005) and
 * migration 0005. Driven by `pnpm test:db`. Fixtures self-clean by their
 * `__dbtest_` prefix: organizations by name, people by Better Auth ID.
 */
const PREFIX = "__dbtest_provision_";

async function cleanup(): Promise<void> {
  const orgs = db.selectFrom("app_organizations").select("id").where("name", "like", `${PREFIX}%`);
  await db.deleteFrom("app_oauth_clients").where("name", "like", `${PREFIX}%`).execute();
  await db.deleteFrom("app_user_roles").where("organization_id", "in", orgs).execute();
  await db
    .deleteFrom("app_role_permissions")
    .where("role_id", "in", (eb) =>
      eb.selectFrom("app_roles").select("id").where("organization_id", "in", orgs),
    )
    .execute();
  await db.deleteFrom("app_roles").where("organization_id", "in", orgs).execute();
  await db
    .deleteFrom("app_organization_memberships")
    .where("organization_id", "in", orgs)
    .execute();
  await db.deleteFrom("app_organizations").where("name", "like", `${PREFIX}%`).execute();
  await db.deleteFrom("app_users").where("better_auth_user_id", "like", `${PREFIX}%`).execute();
}

async function person(handle: string, status = "active"): Promise<string> {
  const userId = `${PREFIX}${handle}`;
  await db
    .insertInto("app_users")
    .values({
      better_auth_user_id: userId,
      primary_email: `${handle}@dbtest.example.com`,
      display_name: handle,
      status,
    })
    .execute();
  return userId;
}

const state = (over: Partial<OrganizationState> = {}): OrganizationState => ({
  version: 1,
  name: `${PREFIX}Corner Bakery`,
  status: "active",
  members: [],
  ...over,
});

const organization = (id: string) =>
  db
    .selectFrom("app_organizations")
    .select(["name", "status"])
    .where("id", "=", id)
    .executeTakeFirst();

/** `handle: membership status, roles` of everybody the organization has a row for. */
async function people(id: string): Promise<Record<string, string>> {
  const rows = await db
    .selectFrom("app_organization_memberships as m")
    .innerJoin("app_users as u", "u.id", "m.app_user_id")
    .leftJoin("app_user_roles as ur", (join) =>
      join
        .onRef("ur.app_user_id", "=", "m.app_user_id")
        .onRef("ur.organization_id", "=", "m.organization_id"),
    )
    .leftJoin("app_roles as r", "r.id", "ur.role_id")
    .where("m.organization_id", "=", id)
    .select([
      "u.display_name",
      "m.status",
      sql<string>`coalesce(string_agg(r.key, ',' order by r.key), '')`.as("roles"),
    ])
    .groupBy(["u.display_name", "m.status"])
    .execute();
  return Object.fromEntries(
    rows.map((r) => [r.display_name ?? "", `${r.status} ${r.roles}`.trim()]),
  );
}

beforeEach(cleanup);
afterAll(async () => {
  await cleanup();
  await pgPool.end();
});

describe("provisionOrganization", () => {
  it("makes the organization under the given ID, with its four roles and its owner", async () => {
    const id = randomUUID();
    const owner = await person("owner");
    const result = await provisionOrganization(
      id,
      state({ members: [{ userId: owner, role: "owner" }] }),
    );
    expect(result).toEqual({ outcome: "created", unknownMembers: [] });
    expect(await organization(id)).toEqual({
      name: `${PREFIX}Corner Bakery`,
      status: "active",
    });
    expect(await people(id)).toEqual({ owner: "active owner" });

    const permissions = await db
      .selectFrom("app_roles as r")
      .innerJoin("app_role_permissions as rp", "rp.role_id", "r.id")
      .innerJoin("app_permissions as p", "p.id", "rp.permission_id")
      .where("r.organization_id", "=", id)
      .select(["r.key as role", "p.key as permission"])
      .execute();
    // The baseline `shell.view` is in the catalog only on a seeded database; the
    // kit gives it to every active member anyway.
    const catalog = (await db.selectFrom("app_permissions").select("key").execute()).map(
      (p) => p.key,
    );
    expect([...new Set(permissions.map((p) => p.role))].sort()).toEqual([
      "billing",
      "manager",
      "owner",
      "staff",
    ]);
    for (const role of ["owner", "manager", "staff", "billing"] as const) {
      expect(
        permissions
          .filter((p) => p.role === role)
          .map((p) => p.permission)
          .sort(),
      ).toEqual(PROVISIONED_ROLES[role].permissions.filter((key) => catalog.includes(key)).sort());
    }
  });

  it("brings it to a newer state: name, status, roles, who joined and who left", async () => {
    const id = randomUUID();
    const [seller, buyer, helper] = [
      await person("seller"),
      await person("buyer"),
      await person("helper"),
    ];
    await provisionOrganization(
      id,
      state({
        members: [
          { userId: seller, role: "admin" },
          { userId: helper, role: "member" },
        ],
      }),
    );
    const result = await provisionOrganization(
      id,
      state({
        version: 2,
        name: `${PREFIX}Corner Cafe`,
        status: "suspended",
        members: [
          { userId: buyer, role: "admin" },
          { userId: helper, role: "admin" },
        ],
      }),
    );
    expect(result).toEqual({ outcome: "updated", unknownMembers: [] });
    expect(await organization(id)).toEqual({ name: `${PREFIX}Corner Cafe`, status: "suspended" });
    expect(await people(id)).toEqual({
      seller: "blocked",
      buyer: "active admin",
      helper: "active admin",
    });
    // Somebody who left can come back.
    await provisionOrganization(
      id,
      state({ version: 3, members: [{ userId: seller, role: "member" }] }),
    );
    expect(await people(id)).toEqual({
      seller: "active member",
      buyer: "blocked",
      helper: "blocked",
    });
  });

  it("makes a role that an organization doesn't have yet, and leaves one that somebody changed", async () => {
    const id = randomUUID();
    const owner = await person("owner");
    await provisionOrganization(id, state({ members: [{ userId: owner, role: "member" }] }));
    // As an organization made before the four roles was: the two older ones only.
    await sql`delete from app_role_permissions where role_id in
      (select id from app_roles where organization_id = ${id} and key in ('owner', 'manager', 'billing'))`.execute(
      db,
    );
    await sql`delete from app_roles where organization_id = ${id} and key in ('owner', 'manager', 'billing')`.execute(
      db,
    );
    await sql`update app_roles set name = 'Front desk' where organization_id = ${id} and key = 'staff'`.execute(
      db,
    );
    await provisionOrganization(
      id,
      state({ version: 2, members: [{ userId: owner, role: "owner" }] }),
    );
    expect(await people(id)).toEqual({ owner: "active owner" });
    const roles = await db
      .selectFrom("app_roles")
      .select(["key", "name"])
      .where("organization_id", "=", id)
      .orderBy("key")
      .execute();
    expect(roles).toEqual([
      { key: "billing", name: "Billing" },
      { key: "manager", name: "Manager" },
      { key: "member", name: "Member" },
      { key: "owner", name: "Owner" },
      { key: "staff", name: "Front desk" },
    ]);
  });

  it("changes nothing for a repeat or an older version that arrives late", async () => {
    const id = randomUUID();
    const owner = await person("owner");
    const newest = state({ version: 5, members: [{ userId: owner, role: "admin" }] });
    await provisionOrganization(id, newest);
    expect(await provisionOrganization(id, newest)).toEqual({ outcome: "unchanged" });
    expect(
      await provisionOrganization(id, state({ version: 4, status: "archived", members: [] })),
    ).toEqual({ outcome: "unchanged" });
    expect((await organization(id))?.status).toBe("active");
    expect(await people(id)).toEqual({ owner: "active admin" });
  });

  it("ends in the newest state when many calls arrive at once", async () => {
    const id = randomUUID();
    const owner = await person("owner");
    const members = [{ userId: owner, role: "admin" as const }];
    const results = await Promise.all(
      [3, 1, 5, 2, 4].map((version) =>
        provisionOrganization(id, state({ version, name: `${PREFIX}v${version}`, members })),
      ),
    );
    expect(results.filter((r) => r.outcome === "created")).toHaveLength(1);
    expect((await organization(id))?.name).toBe(`${PREFIX}v5`);
    expect(await people(id)).toEqual({ owner: "active admin" });
  });

  it("never touches an organization that was not made here", async () => {
    const { id } = await db
      .insertInto("app_organizations")
      .values({ slug: `${PREFIX}own`, name: `${PREFIX}Own` })
      .returning("id")
      .executeTakeFirstOrThrow();
    expect(await provisionOrganization(id, state({ version: 9, status: "archived" }))).toEqual({
      outcome: "not_provisioned",
    });
    expect(await organization(id)).toEqual({ name: `${PREFIX}Own`, status: "active" });
  });

  it("never brings a deleted organization back", async () => {
    const id = randomUUID();
    await provisionOrganization(id, state());
    await cleanup();
    expect(await provisionOrganization(id, state({ version: 2 }))).toEqual({
      outcome: "not_provisioned",
    });
    expect(await organization(id)).toBeUndefined();
  });

  it("leaves accounts alone, and names people it does not know", async () => {
    const id = randomUUID();
    const blocked = await person("blocked", "blocked");
    const result = await provisionOrganization(
      id,
      state({
        members: [
          { userId: blocked, role: "admin" },
          { userId: `${PREFIX}nobody`, role: "member" },
        ],
      }),
    );
    expect(result).toEqual({ outcome: "created", unknownMembers: [`${PREFIX}nobody`] });
    const account = await db
      .selectFrom("app_users")
      .select("status")
      .where("better_auth_user_id", "=", blocked)
      .executeTakeFirstOrThrow();
    expect(account.status).toBe("blocked");
  });

  it("keeps a role that an operator added for somebody who stays", async () => {
    const id = randomUUID();
    const owner = await person("owner");
    const members = [{ userId: owner, role: "admin" as const }];
    await provisionOrganization(id, state({ members }));
    await sql`
      with role as (
        insert into app_roles (organization_id, key, name) values (${id}, 'extra', 'Extra') returning id
      )
      insert into app_user_roles (app_user_id, organization_id, role_id)
      select u.id, ${id}, role.id from app_users u, role where u.better_auth_user_id = ${owner}
    `.execute(db);
    await provisionOrganization(id, state({ version: 2, members }));
    expect(await people(id)).toEqual({ owner: "active admin,extra" });
  });

  it("keeps the Billing role beside another one, and takes it from whoever only had it or left", async () => {
    const id = randomUUID();
    const [owner, staff, books] = [
      await person("owner"),
      await person("staff"),
      await person("books"),
    ];
    const at = (version: number, members: OrganizationState["members"]) =>
      provisionOrganization(id, state({ version, members }));
    await at(1, [
      { userId: owner, role: "owner" },
      { userId: staff, role: "staff" },
      { userId: books, role: "billing" },
    ]);
    // The owner gives it in the console, which the application never hears of.
    await sql`
      insert into app_user_roles (app_user_id, organization_id, role_id)
      select u.id, ${id}, r.id from app_users u, app_roles r
       where u.better_auth_user_id = ${staff} and r.organization_id = ${id} and r.key = 'billing'
    `.execute(db);
    await at(2, [
      { userId: owner, role: "owner" },
      { userId: staff, role: "manager" },
      { userId: books, role: "staff" },
    ]);
    expect(await people(id)).toEqual({
      owner: "active owner",
      staff: "active billing,manager",
      books: "active staff",
    });
    await at(3, [{ userId: owner, role: "owner" }]);
    expect((await people(id)).staff).toBe("blocked");
  });
});

describe("one provisioning client (0005)", () => {
  it("lets one active client hold the scope", async () => {
    const service = await person("service");
    const add = (name: string, status = "active") =>
      sql`
        insert into app_oauth_clients (client_id, client_secret_hash, name, app_user_id, scopes, status)
        select ${PREFIX + name}, ${PREFIX + name}, ${PREFIX + name}, id,
               array[${ORGANIZATION_PROVISION_SCOPE}]::text[], ${status}
        from app_users where better_auth_user_id = ${service}
      `.execute(db);
    expect(await activePlatformClientExists(ORGANIZATION_PROVISION_SCOPE)).toBe(false);
    await add("old", "revoked");
    await add("one");
    expect(await activePlatformClientExists(ORGANIZATION_PROVISION_SCOPE)).toBe(true);
    await expect(add("two")).rejects.toThrow(/app_oauth_clients_one_provisioning_client/);
  });
});
