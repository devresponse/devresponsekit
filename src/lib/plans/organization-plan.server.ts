import "server-only";
import { sql, type Transaction } from "kysely";
import { db } from "@/db/database";
import type { AppDatabase } from "@/db/schema/app-schema";
import { getServerEnv } from "@/lib/env";
import { PLAN_ROLE_PREFIX, planRoleKey } from "@/lib/plans/plan-role";
import { VOICE_PLAN_FEATURES, dependsOnPlan, planPermission } from "@/lib/voice/plan-permissions";
import type { VoicePlanFeature } from "@/lib/voice/plan-permissions";

/**
 * The plan of an organization (ADR-0006): Voice's billing says which tier an
 * organization is on, and the kit holds a permission that depends on a tier
 * back while the organization's plan lacks it.
 */

export interface OrganizationPlan {
  /** Grows with every change that Voice sends for this organization. */
  version: number;
  plan: { key: string; version: number; name: string; features: ReadonlyArray<string> };
  /** When the plan stops counting by itself, or null when it runs on. */
  endsAt: Date | null;
}

export type PlanResult =
  /** `unknownFeatures`: what this kit has no permission for. The rest was applied. */
  | { outcome: "applied"; version: number; unknownFeatures: string[] }
  /** `version`, the one sent or a newer one, was applied before. Nothing changed. */
  | { outcome: "unchanged"; version: number }
  /** The kit has no such organization. */
  | { outcome: "not_found" };

export async function setOrganizationPlan(
  organizationId: string,
  input: OrganizationPlan,
): Promise<PlanResult> {
  return db.transaction().execute(async (trx) => {
    // Two calls for one organization go one after the other, also the two first ones.
    await sql`select pg_advisory_xact_lock(hashtextextended(${`plan:${organizationId}`}, 0))`.execute(
      trx,
    );
    const organization = await trx
      .selectFrom("app_organizations")
      .select("id")
      .where("id", "=", organizationId)
      .executeTakeFirst();
    if (!organization) return { outcome: "not_found" };
    const known = await trx
      .selectFrom("app_organization_plans")
      .select("version")
      .where("organization_id", "=", organizationId)
      .executeTakeFirst();
    // `bigint` arrives as text.
    const held = Number(known?.version ?? 0);
    if (held >= input.version) return { outcome: "unchanged", version: held };

    const features = [...new Set(input.plan.features)];
    const keys = features.filter(isFeature).map(planPermission);
    const roleId = await writePlanRole(trx, input.plan, keys);
    const row = { role_id: roleId, version: input.version, ends_at: input.endsAt };
    await trx
      .insertInto("app_organization_plans")
      .values({ organization_id: organizationId, ...row })
      .onConflict((oc) =>
        oc.column("organization_id").doUpdateSet({ ...row, updated_at: new Date() }),
      )
      .execute();
    return {
      outcome: "applied",
      version: input.version,
      unknownFeatures: features.filter((f) => !isFeature(f)),
    };
  });
}

function isFeature(feature: string): feature is VoicePlanFeature {
  return Object.hasOwn(VOICE_PLAN_FEATURES, feature);
}

/** Makes the plan's role hold exactly `keys`, and returns its ID. */
async function writePlanRole(
  trx: Transaction<AppDatabase>,
  plan: OrganizationPlan["plan"],
  keys: ReadonlyArray<string>,
): Promise<string> {
  const key = planRoleKey(plan);
  // Every organization on this tier shares the role, so its writers take turns.
  await sql`select pg_advisory_xact_lock(hashtextextended(${`plan-role:${key}`}, 0))`.execute(trx);
  const name = `${plan.name} plan`;
  const existing = await trx
    .selectFrom("app_roles")
    .select(["id", "name"])
    .where("organization_id", "is", null)
    .where("key", "=", key)
    .executeTakeFirst();
  const id =
    existing?.id ??
    (
      await trx
        .insertInto("app_roles")
        .values({ organization_id: null, key, name })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
  if (existing && existing.name !== name) {
    await trx.updateTable("app_roles").set({ name }).where("id", "=", id).execute();
  }
  const permissions =
    keys.length === 0
      ? []
      : await trx
          .selectFrom("app_permissions")
          .select("id")
          .where("key", "in", [...keys])
          .execute();
  const ids = permissions.map((p) => p.id);
  await trx
    .deleteFrom("app_role_permissions")
    .where("role_id", "=", id)
    .$if(ids.length > 0, (q) => q.where("permission_id", "not in", ids))
    .execute();
  if (ids.length > 0) {
    await trx
      .insertInto("app_role_permissions")
      .values(ids.map((permission_id) => ({ role_id: id, permission_id })))
      .onConflict((oc) => oc.doNothing())
      .execute();
  }
  return id;
}

/**
 * Which of `keys`, all held through a person's own roles in the organization,
 * its plan holds back. Nothing when none depends on a plan (no query then), and
 * nothing in the operator's own organization. No plan, or one that ended, holds
 * all of them back.
 */
export async function withheldByPlan(
  organizationId: string,
  keys: ReadonlyArray<string>,
): Promise<string[]> {
  const planKeys = keys.filter(dependsOnPlan);
  if (planKeys.length === 0) return [];
  if (organizationId === (getServerEnv().VOICE_OPERATOR_ORG_ID ?? null)) return [];
  const rows = await db
    .selectFrom("app_organization_plans as op")
    .innerJoin("app_roles as r", "r.id", "op.role_id")
    .innerJoin("app_role_permissions as rp", "rp.role_id", "r.id")
    .innerJoin("app_permissions as p", "p.id", "rp.permission_id")
    .select("p.key as key")
    .where("op.organization_id", "=", organizationId)
    .where("r.organization_id", "is", null)
    .where("r.key", "like", `${PLAN_ROLE_PREFIX}%`)
    .where((eb) => eb.or([eb("op.ends_at", "is", null), eb("op.ends_at", ">", sql<Date>`now()`)]))
    .execute();
  const included = new Set(rows.map((r) => r.key));
  return planKeys.filter((key) => !included.has(key));
}
