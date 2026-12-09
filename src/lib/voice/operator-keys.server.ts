import "server-only";
import type { Kysely } from "kysely";
import { db } from "@/db/database";
import type { AppDatabase } from "@/db/schema/app-schema";
import { getServerEnv } from "@/lib/env";
import { VOICE_OPERATOR_PERMISSIONS, isVoiceOperatorPermission } from "@/lib/voice/permissions";

/**
 * Where the two Voice operator keys may sit (ADR-0003, docs/architecture.md;
 * the token spec's rule 6).
 *
 * `voice.ops.read` and `voice.ops.manage` open Voice's `/v1/ops`, which reaches
 * every customer. So only a super admin gives them, one person at a time,
 * through a role in the operator's own organization (DevResponse's, named by
 * `VOICE_OPERATOR_ORG_ID`):
 *
 *   - Nobody else can confer them: `conferrablePermissions` leaves them out of
 *     every non-superadmin's and every bearer credential's conferrable set, so
 *     the AUTHZ-3 guard at each grant route refuses them.
 *   - A super admin attaches them only to a role of the operator organization,
 *     never to a global role or one in another tenant, and never to a role a
 *     group bundles (a group hands its roles to every member at once).
 *   - A role carrying either key is never bundled into a group and never
 *     offered through an invitation (which grants it to whoever accepts).
 *   - No seed gives them to any role (`baseline-roles.ts`, `dev-init.ts`).
 *
 * The token endpoint applies the last rule as well: it puts the keys into a
 * Voice token's `scope` only when `org` is the operator organization, so a key
 * that reached another tenant some other way (an old row, a moved setting)
 * still never leaves the kit there.
 */

/** Why a placement was refused; recorded as the refusal row's `metadata.reason`. */
export type OperatorKeyPlacementProblem =
  /** `VOICE_OPERATOR_ORG_ID` is unset, so no role may carry the keys. */
  | "voice_operator_org_not_configured"
  /** The role is global or belongs to another organization. */
  | "voice_operator_key_outside_operator_org"
  /** The role is bundled into a group. */
  | "voice_operator_key_on_group_role"
  /** The role carries an operator key and a group would bundle it. */
  | "voice_operator_role_in_group"
  /** The role carries an operator key and an invitation would grant it. */
  | "voice_operator_role_in_invitation";

/** The operator keys among `keys` (empty when there are none). */
export function operatorKeysAmong(keys: ReadonlyArray<string>): string[] {
  return [...new Set(keys.filter(isVoiceOperatorPermission))];
}

/** The configured operator organization, or `null` when Voice is not set up. */
export function voiceOperatorOrgId(): string | null {
  return getServerEnv().VOICE_OPERATOR_ORG_ID ?? null;
}

/**
 * The problem with attaching `addedKeys` to a role, or `null` when nothing in
 * them is an operator key or the role is a fit place for one. Applies to every
 * caller, super admins included: the AUTHZ-3 guard already keeps everyone else
 * from conferring the keys at all.
 */
export async function operatorKeyRoleProblem(
  role: { id: string; organization_id: string | null },
  addedKeys: ReadonlyArray<string>,
  executor: Kysely<AppDatabase> = db,
): Promise<OperatorKeyPlacementProblem | null> {
  if (operatorKeysAmong(addedKeys).length === 0) return null;
  const operatorOrgId = voiceOperatorOrgId();
  if (!operatorOrgId) return "voice_operator_org_not_configured";
  if (role.organization_id !== operatorOrgId) return "voice_operator_key_outside_operator_org";
  const bundled = await executor
    .selectFrom("app_group_roles")
    .select("group_id")
    .where("role_id", "=", role.id)
    .limit(1)
    .executeTakeFirst();
  return bundled ? "voice_operator_key_on_group_role" : null;
}

/** The ids among `roleIds` whose role carries `voice.ops.read` or `voice.ops.manage`. */
export async function rolesCarryingOperatorKeys(
  roleIds: ReadonlyArray<string>,
  executor: Kysely<AppDatabase> = db,
): Promise<string[]> {
  if (roleIds.length === 0) return [];
  const rows = await executor
    .selectFrom("app_role_permissions as rp")
    .innerJoin("app_permissions as p", "p.id", "rp.permission_id")
    .select(["rp.role_id as role_id", "p.key as key"])
    .where("rp.role_id", "in", [...roleIds])
    .where("p.key", "in", [...VOICE_OPERATOR_PERMISSIONS])
    .execute();
  // The key is checked again here, so the answer never rests on the filter alone.
  return [...new Set(rows.filter((r) => isVoiceOperatorPermission(r.key)).map((r) => r.role_id))];
}
