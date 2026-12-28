import "server-only";
import { sql, type Transaction } from "kysely";
import { db } from "@/db/database";
import type { AppDatabase } from "@/db/schema/app-schema";
import { SHELL_BASELINE_PERMISSION } from "@/lib/admin/permissions";

/**
 * Keeps an organization exactly as the application that made it says
 * (ADR-0005). The application sends the whole state, with a version that grows
 * with every change, so a repeat, a crash halfway or two calls out of order
 * all end in the newest state.
 *
 * What it can never do:
 * - touch an organization that was not made here (`app_provisioned_organizations`);
 * - change an account: `app_users.status` and the ban are not written, so a
 *   blocked person stays blocked in every organization;
 * - give more than the two roles below, or touch a role that an operator gave.
 */

/** The roles of a provisioned organization, as the seed's baseline defines them. */
export const PROVISIONED_ROLES = {
  admin: {
    name: "Administrator",
    permissions: [
      SHELL_BASELINE_PERMISSION,
      "admin.users.read",
      "admin.users.manage",
      "admin.audit.read",
    ],
  },
  member: { name: "Member", permissions: [SHELL_BASELINE_PERMISSION] },
} as const;
export type ProvisionedRole = keyof typeof PROVISIONED_ROLES;
const ROLE_KEYS = Object.keys(PROVISIONED_ROLES) as ProvisionedRole[];

export interface OrganizationState {
  version: number;
  name: string;
  status: "active" | "suspended" | "archived";
  /** Better Auth user IDs, the `sub` of every token the application sees. */
  members: ReadonlyArray<{ userId: string; role: ProvisionedRole }>;
}

export type ProvisionResult =
  | { outcome: "created" | "updated"; unknownMembers: string[] }
  /** A newer version, or this one, was applied before. Nothing changed. */
  | { outcome: "unchanged" }
  /** The ID belongs to an organization that this kit's people made, or to a deleted one. */
  | { outcome: "not_provisioned" };

type Trx = Transaction<AppDatabase>;

export async function provisionOrganization(
  id: string,
  state: OrganizationState,
): Promise<ProvisionResult> {
  return db.transaction().execute(async (trx) => {
    // Two calls for one organization go one after the other, also the two first ones.
    await sql`select pg_advisory_xact_lock(hashtextextended(${`provision:${id}`}, 0))`.execute(trx);
    const known = await trx
      .selectFrom("app_provisioned_organizations")
      .select("version")
      .where("organization_id", "=", id)
      .executeTakeFirst();
    // `bigint` arrives as text.
    if (known && Number(known.version) >= state.version) return { outcome: "unchanged" };

    if (known) {
      await trx
        .updateTable("app_organizations")
        .set({ name: state.name, status: state.status, updated_at: new Date() })
        .where("id", "=", id)
        .execute();
      await trx
        .updateTable("app_provisioned_organizations")
        .set({ version: state.version, updated_at: new Date() })
        .where("organization_id", "=", id)
        .execute();
    } else {
      if (await idIsTaken(trx, id)) return { outcome: "not_provisioned" };
      await trx
        .insertInto("app_organizations")
        .values({ id, slug: `org-${id}`, name: state.name, status: state.status })
        .execute();
      await trx
        .insertInto("app_provisioned_organizations")
        .values({ organization_id: id, version: state.version })
        .execute();
      await createRoles(trx, id);
    }
    const unknownMembers = await setMembers(trx, id, state.members);
    return { outcome: known ? "updated" : "created", unknownMembers };
  });
}

async function idIsTaken(trx: Trx, id: string): Promise<boolean> {
  const live = await trx
    .selectFrom("app_organizations")
    .select("id")
    .where("id", "=", id)
    .executeTakeFirst();
  const deleted = await trx
    .selectFrom("app_deleted_organizations")
    .select("id")
    .where("id", "=", id)
    .executeTakeFirst();
  return live !== undefined || deleted !== undefined;
}

async function createRoles(trx: Trx, organizationId: string): Promise<void> {
  for (const key of ROLE_KEYS) {
    const { name, permissions } = PROVISIONED_ROLES[key];
    const role = await trx
      .insertInto("app_roles")
      .values({ organization_id: organizationId, key, name })
      .returning("id")
      .executeTakeFirstOrThrow();
    await trx
      .insertInto("app_role_permissions")
      .columns(["role_id", "permission_id"])
      .expression((eb) =>
        eb
          .selectFrom("app_permissions")
          .select([sql<string>`${role.id}::uuid`.as("role_id"), "id"])
          .where("key", "in", [...permissions]),
      )
      .execute();
  }
}

/** Makes the members the given ones, and returns those the kit has no account for. */
async function setMembers(
  trx: Trx,
  organizationId: string,
  wanted: OrganizationState["members"],
): Promise<string[]> {
  const roleOf = new Map(wanted.map((m) => [m.userId, m.role]));
  const people =
    roleOf.size === 0
      ? []
      : await trx
          .selectFrom("app_users")
          .select(["id", "better_auth_user_id"])
          .where("better_auth_user_id", "in", [...roleOf.keys()])
          .execute();
  const ids = people.map((p) => p.id);

  // Whoever left: no roles, and a membership that counts for nothing (F-09's
  // resolver takes only an active one). The row stays, because deleting it
  // would leave the person's group memberships behind (F-12).
  await trx
    .deleteFrom("app_user_roles")
    .where("organization_id", "=", organizationId)
    .$if(ids.length > 0, (q) => q.where("app_user_id", "not in", ids))
    .execute();
  await trx
    .updateTable("app_organization_memberships")
    .set({ status: "blocked", pre_deactivation_status: null, updated_at: new Date() })
    .where("organization_id", "=", organizationId)
    .where("status", "!=", "blocked")
    .$if(ids.length > 0, (q) => q.where("app_user_id", "not in", ids))
    .execute();

  if (ids.length > 0) {
    await trx
      .insertInto("app_organization_memberships")
      .values(
        ids.map((app_user_id) => ({
          organization_id: organizationId,
          app_user_id,
          status: "active",
        })),
      )
      .onConflict((oc) =>
        oc
          .columns(["organization_id", "app_user_id"])
          .doUpdateSet({ status: "active", pre_deactivation_status: null, updated_at: new Date() }),
      )
      .execute();
    const roles = await trx
      .selectFrom("app_roles")
      .select(["id", "key"])
      .where("organization_id", "=", organizationId)
      .where("key", "in", ROLE_KEYS)
      .execute();
    for (const role of roles) {
      const holders = people
        .filter((p) => roleOf.get(p.better_auth_user_id ?? "") === role.key)
        .map((p) => p.id);
      await trx
        .deleteFrom("app_user_roles")
        .where("role_id", "=", role.id)
        .$if(holders.length > 0, (q) => q.where("app_user_id", "not in", holders))
        .execute();
      if (holders.length === 0) continue;
      await trx
        .insertInto("app_user_roles")
        .values(
          holders.map((app_user_id) => ({
            app_user_id,
            organization_id: organizationId,
            role_id: role.id,
          })),
        )
        .onConflict((oc) => oc.doNothing())
        .execute();
    }
  }
  const found = new Set(people.map((p) => p.better_auth_user_id));
  return [...roleOf.keys()].filter((userId) => !found.has(userId));
}
