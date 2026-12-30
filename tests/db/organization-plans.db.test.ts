import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { sql } from "kysely";
import { db, pgPool } from "@/db/database";
import { getUserAccessContext, roleHeldPermissions } from "@/lib/auth-status";
import { setOrganizationPlan, type OrganizationPlan } from "@/lib/plans/organization-plan.server";
import { provisionOrganization } from "@/lib/provisioning/organizations.server";
import { ORGANIZATION_PLAN_SCOPE } from "@/lib/provisioning/scope";
import type * as EnvModule from "@/lib/env";

/**
 * DB-BACKED tests for plan roles (ADR-0006) and migration 0006. Driven by
 * `pnpm test:db`. Fixtures self-clean by their `__dbtest_plan_` prefix
 * (organizations and clients by name, people by Better Auth ID) and by the tier
 * key `dbtest`.
 */
const env = vi.hoisted(() => ({ operatorOrgId: undefined as string | undefined }));
vi.mock("@/lib/env", async () => {
  const actual = await vi.importActual<typeof EnvModule>("@/lib/env");
  return {
    ...actual,
    getServerEnv: () => ({ ...actual.getServerEnv(), VOICE_OPERATOR_ORG_ID: env.operatorOrgId }),
  };
});

const PREFIX = "__dbtest_plan_";
const TIER = "dbtest";

async function cleanup(): Promise<void> {
  const orgs = db.selectFrom("app_organizations").select("id").where("name", "like", `${PREFIX}%`);
  const roles = db
    .selectFrom("app_roles")
    .select("id")
    .where((eb) => eb.or([eb("organization_id", "in", orgs), eb("key", "like", `plan.${TIER}%`)]));
  await db.deleteFrom("app_oauth_clients").where("name", "like", `${PREFIX}%`).execute();
  await db.deleteFrom("app_organization_plans").where("role_id", "in", roles).execute();
  await db.deleteFrom("app_user_roles").where("role_id", "in", roles).execute();
  await db.deleteFrom("app_role_permissions").where("role_id", "in", roles).execute();
  await db
    .deleteFrom("app_organization_memberships")
    .where("organization_id", "in", orgs)
    .execute();
  await db
    .deleteFrom("app_roles")
    .where((eb) => eb.or([eb("organization_id", "in", orgs), eb("key", "like", `plan.${TIER}%`)]))
    .execute();
  await db.deleteFrom("app_organizations").where("name", "like", `${PREFIX}%`).execute();
  await db.deleteFrom("app_users").where("better_auth_user_id", "like", `${PREFIX}%`).execute();
}

const plan = (
  version: number,
  features: string[],
  over: Partial<OrganizationPlan> = {},
): OrganizationPlan => ({
  version,
  plan: { key: TIER, version: 1, name: "Test", features },
  endsAt: null,
  ...over,
});

/** A business made as AlloPages makes one, with one person in `role`. */
async function business(role: "owner" | "manager" | "staff" | "billing" = "owner") {
  const id = randomUUID();
  const userId = `${PREFIX}${randomUUID()}`;
  await db
    .insertInto("app_users")
    .values({
      better_auth_user_id: userId,
      primary_email: `${userId}@dbtest.example.com`,
      display_name: "Person",
      status: "active",
    })
    .execute();
  await provisionOrganization(id, {
    version: 1,
    name: `${PREFIX}Corner Bakery`,
    status: "active",
    members: [{ userId, role }],
  });
  const access = () => getUserAccessContext(userId, { organizationId: id });
  const features = async () =>
    (await access()).permissions
      .filter((key) => key.startsWith("voice.plan."))
      .map((key) => key.slice("voice.plan.".length))
      .sort();
  return { id, userId, access, features };
}

const planRole = () =>
  db
    .selectFrom("app_roles as r")
    .leftJoin("app_role_permissions as rp", "rp.role_id", "r.id")
    .leftJoin("app_permissions as p", "p.id", "rp.permission_id")
    .where("r.key", "=", `plan.${TIER}.v1`)
    .where("r.organization_id", "is", null)
    .select(["r.name as name", "p.key as key"])
    .orderBy("p.key")
    .execute();

beforeAll(cleanup);
afterAll(async () => {
  await cleanup();
  await pgPool.end();
});

describe("a plan as a role", () => {
  it("lets a person use a feature only when their own role and the plan both have it", async () => {
    const owner = await business("owner");
    const manager = await business("manager");
    expect(await owner.features()).toEqual([]);

    for (const { id } of [owner, manager]) {
      expect(await setOrganizationPlan(id, plan(1, ["texts", "campaigns", "webhooks"]))).toEqual({
        outcome: "applied",
        version: 1,
        unknownFeatures: [],
      });
    }
    expect(await owner.features()).toEqual(["campaigns", "texts", "webhooks"]);
    // The plan has webhooks; the Manager role does not.
    expect(await manager.features()).toEqual(["campaigns", "texts"]);
    // Everything else never depended on the plan.
    expect((await manager.access()).permissions).toEqual(
      expect.arrayContaining(["voice.calls.manage", "voice.billing.read", "shell.view"]),
    );
  });

  it("gives the Billing role the plan and the invoices, and no calls", async () => {
    const { id, access } = await business("billing");
    await setOrganizationPlan(id, plan(1, ["texts"]));
    expect((await access()).permissions.filter((key) => key.startsWith("voice.")).sort()).toEqual([
      "voice.billing.manage",
      "voice.billing.read",
    ]);
  });

  it("takes a feature away when the organization moves to a smaller plan, and still says who could give it", async () => {
    const { id, access, features } = await business();
    await setOrganizationPlan(id, plan(1, ["texts", "outbound"]));
    await setOrganizationPlan(
      id,
      plan(2, [], { plan: { key: `${TIER}-free`, version: 1, name: "Free", features: [] } }),
    );
    expect(await features()).toEqual([]);
    const context = await access();
    expect(context.permissions).toContain("voice.outbound.manage");
    expect(context.withheldByPlan).toContain("voice.plan.outbound");
    expect(roleHeldPermissions(context)).toContain("voice.plan.outbound");
  });

  it("stops by itself when the plan ends", async () => {
    const { id, features } = await business();
    await setOrganizationPlan(id, plan(1, ["texts"], { endsAt: new Date(Date.now() + 60_000) }));
    expect(await features()).toEqual(["texts"]);
    await setOrganizationPlan(id, plan(2, ["texts"], { endsAt: new Date(Date.now() - 1_000) }));
    expect(await features()).toEqual([]);
  });

  it("exempts the operator's own organization", async () => {
    const { id, access } = await business();
    env.operatorOrgId = id;
    try {
      expect((await access()).permissions).toContain("voice.plan.campaigns");
    } finally {
      env.operatorOrgId = undefined;
    }
  });
});

describe("setOrganizationPlan", () => {
  it("keeps one role for a tier, holding exactly what was sent last", async () => {
    const one = await business();
    const two = await business();
    await setOrganizationPlan(one.id, plan(1, ["texts", "email"]));
    await setOrganizationPlan(two.id, plan(1, ["texts", "own_keys"]));
    expect(await planRole()).toEqual([
      { name: "Test plan", key: "voice.plan.own_keys" },
      { name: "Test plan", key: "voice.plan.texts" },
    ]);
  });

  it("names a feature this kit doesn't know, and applies the rest", async () => {
    const { id, features } = await business();
    expect(await setOrganizationPlan(id, plan(1, ["texts", "fax"]))).toEqual({
      outcome: "applied",
      version: 1,
      unknownFeatures: ["fax"],
    });
    expect(await features()).toEqual(["texts"]);
  });

  it("changes nothing for a repeat or an older version that arrives late", async () => {
    const { id, features } = await business();
    await setOrganizationPlan(id, plan(5, ["texts"]));
    for (const version of [5, 4]) {
      expect(await setOrganizationPlan(id, plan(version, []))).toEqual({
        outcome: "unchanged",
        version: 5,
      });
    }
    expect(await features()).toEqual(["texts"]);
  });

  it("ends in the newest state when many calls arrive at once, for one organization and several", async () => {
    const all = await Promise.all([business(), business(), business()]);
    await Promise.all(
      all.flatMap(({ id }) =>
        [3, 1, 2].map((version) => setOrganizationPlan(id, plan(version, ["texts"]))),
      ),
    );
    for (const { id } of all) {
      const row = await db
        .selectFrom("app_organization_plans")
        .select("version")
        .where("organization_id", "=", id)
        .executeTakeFirstOrThrow();
      expect(Number(row.version)).toBe(3);
    }
    expect(await planRole()).toHaveLength(1);
  });

  it("knows no organization that isn't there", async () => {
    expect(await setOrganizationPlan(randomUUID(), plan(1, []))).toEqual({ outcome: "not_found" });
  });
});

describe("migration 0006", () => {
  it("lets one active client hold the scope", async () => {
    const { userId } = await business();
    const add = (name: string) =>
      sql`
        insert into app_oauth_clients (client_id, client_secret_hash, name, app_user_id, scopes, status)
        select ${PREFIX + name}, ${PREFIX + name}, ${PREFIX + name}, id,
               array[${ORGANIZATION_PLAN_SCOPE}]::text[], 'active'
        from app_users where better_auth_user_id = ${userId}
      `.execute(db);
    await add("one");
    await expect(add("two")).rejects.toThrow(/app_oauth_clients_one_plans_client/);
  });
});
