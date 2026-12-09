import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { sql } from "kysely";
import { db, pgPool } from "@/db/database";
import { readVoiceOrganization, readVoiceUser } from "@/lib/voice/organization-lookup.server";
import { activePlatformClientExists } from "@/lib/voice/platform-client.server";
import { PLATFORM_VOICE_LOOKUP_SCOPE } from "@/lib/voice/platform-scope";

/**
 * DB-BACKED tests for DevResponse Voice's organization lookup (ADR-0003; token
 * spec rules 10 to 12) and migration 0004:
 *
 *   - deleting an organization records its ID and last name in the same
 *     transaction, and a rolled-back deletion records nothing;
 *   - a recorded ID is never given to a new organization;
 *   - the lookup answers active, suspended (empty lists), deleted and unknown;
 *   - the three lists come from permissions held now, directly or through a
 *     group, and leave out a member the kit would refuse;
 *   - at most one active platform client (the partial unique index).
 *
 * Driven by `pnpm test:db`. Fixtures use a `__dbtest_` prefix and self-clean.
 */
const PREFIX = "__dbtest_voicelookup_";

async function cleanup(): Promise<void> {
  await db.deleteFrom("app_oauth_clients").where("name", "like", `${PREFIX}%`).execute();
  await db
    .deleteFrom("app_group_memberships")
    .where("group_id", "in", (eb) =>
      eb.selectFrom("app_groups").select("id").where("key", "like", `${PREFIX}%`),
    )
    .execute();
  await db.deleteFrom("app_groups").where("key", "like", `${PREFIX}%`).execute();
  await db
    .deleteFrom("app_user_roles")
    .where("role_id", "in", (eb) =>
      eb.selectFrom("app_roles").select("id").where("key", "like", `${PREFIX}%`),
    )
    .execute();
  await db
    .deleteFrom("app_role_permissions")
    .where("role_id", "in", (eb) =>
      eb.selectFrom("app_roles").select("id").where("key", "like", `${PREFIX}%`),
    )
    .execute();
  await db.deleteFrom("app_roles").where("key", "like", `${PREFIX}%`).execute();
  await db
    .deleteFrom("app_organization_memberships")
    .where("app_user_id", "in", (eb) =>
      eb.selectFrom("app_users").select("id").where("better_auth_user_id", "like", `${PREFIX}%`),
    )
    .execute();
  await db.deleteFrom("app_users").where("better_auth_user_id", "like", `${PREFIX}%`).execute();
  await db.deleteFrom("app_organizations").where("slug", "like", `${PREFIX}%`).execute();
}

async function newOrg(slug: string, status = "active"): Promise<string> {
  const row = await db
    .insertInto("app_organizations")
    .values({ slug: `${PREFIX}${slug}`, name: `DBTest ${slug}`, status })
    .returning("id")
    .executeTakeFirstOrThrow();
  return row.id;
}

async function newUser(handle: string, status = "active"): Promise<string> {
  const row = await db
    .insertInto("app_users")
    .values({
      better_auth_user_id: `${PREFIX}${handle}`,
      primary_email: `${handle}@dbtest.example.com`,
      display_name: `DBTest ${handle}`,
      status,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  return row.id;
}

async function join(userId: string, orgId: string, status = "active"): Promise<void> {
  await db
    .insertInto("app_organization_memberships")
    .values({ organization_id: orgId, app_user_id: userId, status })
    .execute();
}

async function roleWith(orgId: string, key: string, permissionKeys: string[]): Promise<string> {
  const role = await db
    .insertInto("app_roles")
    .values({ organization_id: orgId, key: `${PREFIX}${key}`, name: `DBTest ${key}` })
    .returning("id")
    .executeTakeFirstOrThrow();
  const permissions = await db
    .selectFrom("app_permissions")
    .select("id")
    .where("key", "in", permissionKeys)
    .execute();
  expect(permissions).toHaveLength(permissionKeys.length);
  await db
    .insertInto("app_role_permissions")
    .values(permissions.map((p) => ({ role_id: role.id, permission_id: p.id })))
    .execute();
  return role.id;
}

async function give(userId: string, orgId: string, roleId: string): Promise<void> {
  await db
    .insertInto("app_user_roles")
    .values({ app_user_id: userId, role_id: roleId, organization_id: orgId })
    .execute();
}

const ids = (list: Array<{ user_id: string }>) => list.map((p) => p.user_id).sort();

beforeEach(cleanup);

afterAll(async () => {
  await cleanup();
  await pgPool.end();
});

describe("the deleted-organization record (0004)", () => {
  it("records the ID and last name when an organization is deleted, and answers `deleted`", async () => {
    const id = await newOrg("gone");
    await db
      .updateTable("app_organizations")
      .set({ name: "Last Name Ltd" })
      .where("id", "=", id)
      .execute();
    await db.deleteFrom("app_organizations").where("id", "=", id).execute();

    const record = await db
      .selectFrom("app_deleted_organizations")
      .select(["id", "name", "deleted_at"])
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    expect(record.name).toBe("Last Name Ltd");

    expect(await readVoiceOrganization(id)).toEqual({
      id,
      name: "Last Name Ltd",
      status: "deleted",
      owners: [],
      billing_managers: [],
      call_readers: [],
    });
  });

  it("records nothing when the deleting transaction rolls back", async () => {
    const id = await newOrg("kept");
    await expect(
      db.transaction().execute(async (trx) => {
        await trx.deleteFrom("app_organizations").where("id", "=", id).execute();
        throw new Error("roll back");
      }),
    ).rejects.toThrow("roll back");
    const record = await db
      .selectFrom("app_deleted_organizations")
      .select("id")
      .where("id", "=", id)
      .executeTakeFirst();
    expect(record).toBeUndefined();
    expect((await readVoiceOrganization(id))?.status).toBe("active");
  });

  it("never gives a deleted organization's ID to a new organization", async () => {
    const id = await newOrg("reused");
    await db.deleteFrom("app_organizations").where("id", "=", id).execute();
    await expect(
      db
        .insertInto("app_organizations")
        .values({ id, slug: `${PREFIX}reused2`, name: "Imposter" })
        .execute(),
    ).rejects.toMatchObject({ code: "23505" });
  });

  it("answers null for an ID the kit never had", async () => {
    expect(await readVoiceOrganization("00000000-0000-4000-8000-00000000abcd")).toBeNull();
  });
});

describe("the organization's people (rule 12)", () => {
  it("lists members by what they hold now, directly or through a group", async () => {
    const org = await newOrg("people");
    const owner = await newUser("owner");
    const admin = await newUser("admin");
    const biller = await newUser("biller");
    const reader = await newUser("reader");
    const viaGroup = await newUser("viagroup");
    const nobody = await newUser("nobody");
    const suspended = await newUser("suspended", "suspended");
    const blocked = await newUser("blocked");
    for (const u of [owner, admin, biller, reader, viaGroup, nobody, suspended]) await join(u, org);
    await join(blocked, org, "blocked");

    await give(owner, org, await roleWith(org, "creds", ["voice.credentials.manage"]));
    await give(admin, org, await roleWith(org, "admin", ["admin.users.manage"]));
    await give(biller, org, await roleWith(org, "bill", ["voice.billing.manage"]));
    const readRole = await roleWith(org, "read", ["voice.calls.read"]);
    await give(reader, org, readRole);
    await give(suspended, org, readRole);
    await give(blocked, org, readRole);
    const group = await db
      .insertInto("app_groups")
      .values({ organization_id: org, key: `${PREFIX}g`, name: "DBTest g" })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("app_group_roles")
      .values({
        group_id: group.id,
        role_id: await roleWith(org, "manage", ["voice.calls.manage"]),
        organization_id: org,
      })
      .execute();
    await db
      .insertInto("app_group_memberships")
      .values({ group_id: group.id, app_user_id: viaGroup })
      .execute();

    const answer = await readVoiceOrganization(org);
    expect(answer?.status).toBe("active");
    expect(ids(answer!.owners)).toEqual([owner, admin].sort());
    expect(ids(answer!.billing_managers)).toEqual([biller]);
    expect(ids(answer!.call_readers)).toEqual([reader, viaGroup].sort());
  });

  it("answers a suspended organization with empty lists", async () => {
    const org = await newOrg("paused", "suspended");
    const reader = await newUser("pausedreader");
    await join(reader, org);
    await give(reader, org, await roleWith(org, "pausedread", ["voice.calls.read"]));
    expect(await readVoiceOrganization(org)).toMatchObject({
      status: "suspended",
      owners: [],
      billing_managers: [],
      call_readers: [],
    });
  });
});

describe("the person lookup", () => {
  it("answers an active member of an active organization, and nobody else", async () => {
    const org = await newOrg("users");
    const paused = await newOrg("users-paused", "suspended");
    const member = await newUser("member");
    const loner = await newUser("loner");
    const onlyPaused = await newUser("onlypaused");
    await join(member, org);
    await join(onlyPaused, paused);

    expect(await readVoiceUser(member)).toEqual({
      id: member,
      primary_email: "member@dbtest.example.com",
      display_name: "DBTest member",
    });
    expect(await readVoiceUser(loner)).toBeNull();
    expect(await readVoiceUser(onlyPaused)).toBeNull();
  });
});

describe("one platform client (0004)", () => {
  it("refuses a second active client holding exactly the platform scope", async () => {
    const owner = await newUser("platformowner");
    const client = (n: string) =>
      db
        .insertInto("app_oauth_clients")
        .values({
          client_id: `${PREFIX}${n}`,
          client_secret_hash: "x".repeat(64),
          app_user_id: owner,
          organization_id: null,
          name: `${PREFIX}${n}`,
          scopes: [PLATFORM_VOICE_LOOKUP_SCOPE],
        })
        .returning("id")
        .executeTakeFirstOrThrow();
    const first = await client("one");
    expect(await activePlatformClientExists()).toBe(true);
    await expect(client("two")).rejects.toMatchObject({
      code: "23505",
      constraint: "app_oauth_clients_one_platform_client",
    });
    // Revoked, it frees the place.
    await db
      .updateTable("app_oauth_clients")
      .set({ status: "revoked", revoked_at: sql<Date>`now()` })
      .where("id", "=", first.id)
      .execute();
    await expect(client("three")).resolves.toBeDefined();
  });
});
