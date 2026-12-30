import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import type { Kysely } from "kysely";
import { z } from "zod";
import { db } from "@/db/database";
import type { AppDatabase } from "@/db/schema/app-schema";
import { auditOrgAction } from "@/lib/admin/audit-helpers.server";
import { adminErrorResponse } from "@/lib/http/errors.server";
import { isAdminPermissionDenial, requireAdminPermission } from "@/lib/admin/permissions.server";
import { DEFAULT_ADMIN_MUTATION_LIMIT, enforceRateLimit } from "@/lib/http/rate-limit.server";
import { canAccessOrg, isSuperadmin } from "@/lib/admin/access-scope.server";
import {
  permissionKeysForRoles,
  conferrablePermissions,
  unheldPermissionKeys,
} from "@/lib/admin/grantable-permissions.server";
import {
  boundedRequestList,
  refuseOperatorKeyPlacement,
  refuseUnconferrable,
} from "@/lib/admin/refusals.server";
import { rolesCarryingOperatorKeys } from "@/lib/voice/operator-keys.server";
import { isUuid } from "@/lib/admin/user-target.server";
import { withAdminRoute } from "@/lib/http/route-handler.server";
import { dualListPatchSchema } from "@/lib/validation/dual-list";
import { roleHeldPermissions } from "@/lib/auth-status";

export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ id: string }> };

async function loadGroup(id: string) {
  return db
    .selectFrom("app_groups")
    .select(["id", "organization_id", "key"])
    .where("id", "=", id)
    .executeTakeFirst();
}

async function currentRoleIds(
  groupId: string,
  executor: Kysely<AppDatabase> = db,
): Promise<string[]> {
  const rows = await executor
    .selectFrom("app_group_roles")
    .select("role_id")
    .where("group_id", "=", groupId)
    .execute();
  return rows.map((r) => r.role_id);
}

/**
 * GET /api/administrator/groups/[id]/roles
 *
 * The roles a group confers. Caller MUST hold `admin.groups.read`.
 */
export const GET = withAdminRoute(async function GET(request: NextRequest, ctx: RouteContext) {
  const guard = await requireAdminPermission(request, "admin.groups.read");
  if (isAdminPermissionDenial(guard)) return guard.response;

  const { id } = await ctx.params;
  if (!isUuid(id)) return adminErrorResponse("invalid_id", 400, request);

  const group = await loadGroup(id);
  if (!group || !canAccessOrg(guard.access, group.organization_id)) {
    return adminErrorResponse("not_found", 404, request);
  }

  const roles = await db
    .selectFrom("app_group_roles as gr")
    .innerJoin("app_roles as r", "r.id", "gr.role_id")
    .select(["r.id as id", "r.key as key", "r.name as name"])
    .where("gr.group_id", "=", id)
    .orderBy("r.key", "asc")
    .execute();

  return NextResponse.json({ roles });
});

/**
 * Review #70: `roleIds` are `app_roles.id` PRIMARY KEYS, so they must be
 * UUID-shaped BEFORE they reach Postgres — a free-form string used in
 * `where("id", "in", …)` against a `uuid` column raises 22P02, which the
 * route surfaces as an opaque 500 instead of the 400 a malformed request
 * deserves. `isUuid` (the shared `UUID_RE`) is the single source of truth so
 * body ids and path ids accept exactly the same shape.
 */
const roleIdSchema = z.string().refine(isUuid, "invalid_uuid");
const idsSchema = z.object({ roleIds: z.array(roleIdSchema).min(1).max(500) }).strict();
/** PATCH: `{ add?, remove? }` role ids (F-38, `dualListPatchSchema`). */
const patchSchema = dualListPatchSchema(roleIdSchema);

/**
 * POST /api/administrator/groups/[id]/roles
 *
 * Attach roles to the group. Body: `{ roleIds: string[] }`. Caller MUST hold
 * `admin.groups.assign`.
 *
 * Guards (ADR-0002): every role must belong to the GROUP'S org — a group may
 * not bundle a global or foreign-org role (404). A non-SUPERADMIN — or ANY
 * bearer credential, since scopes bound it (P1-1) — may bundle only roles
 * whose conferred permissions are a subset of their own conferrable set
 * (privilege escalation → 403 and an `admin.permission.conferral_denied` row,
 * AUTHZ-3, F-58); this subsumes the old `superuser`-marker check (review #138).
 */
export const POST = withAdminRoute(async function POST(request: NextRequest, ctx: RouteContext) {
  const guard = await requireAdminPermission(request, "admin.groups.assign");
  if (isAdminPermissionDenial(guard)) return guard.response;

  const limited = enforceRateLimit(
    "admin.groups.assign",
    guard.betterAuthUserId,
    DEFAULT_ADMIN_MUTATION_LIMIT,
    request,
    guard.requestId,
  );
  if (limited) return limited;

  const { id } = await ctx.params;
  if (!isUuid(id)) return adminErrorResponse("invalid_id", 400, request);

  let json: unknown;
  try {
    json = await request.json();
  } catch {
    return adminErrorResponse("invalid_body", 400, request);
  }
  const parsed = idsSchema.safeParse(json);
  if (!parsed.success) return adminErrorResponse("invalid_body", 400, request);

  const group = await loadGroup(id);
  if (!group || !canAccessOrg(guard.access, group.organization_id)) {
    return adminErrorResponse("not_found", 404, request);
  }

  // Review #70: dedupe BEFORE the count compare. The DB returns one row per
  // distinct id, so `["r1","r1"]` used to yield 1 row against a length of 2
  // and produced a false `role_not_found` 404 for a body that names only
  // real roles. The deduped list is also what we insert (the audit records
  // what the insert returned, F-38).
  const roleIds = [...new Set(parsed.data.roleIds)];

  // Every requested role must exist AND belong to the group's own org.
  const roles = await db
    .selectFrom("app_roles")
    .select(["id", "organization_id"])
    .where("id", "in", roleIds)
    .execute();
  const sameOrg = roles.filter((r) => r.organization_id === group.organization_id);
  if (sameOrg.length !== roleIds.length) {
    return adminErrorResponse("role_not_found", 404, request);
  }

  // Privilege-escalation guard (AUTHZ-3): a non-SUPERADMIN may bundle into a
  // group only roles whose conferred permissions are a subset of their own —
  // group roles confer their permissions to every member (ADR-0002), so this
  // prevents an org admin from assembling a group that out-authorizes them.
  // Subsumes the old `superuser`-marker-only check.
  // A bearer credential is bounded by its scopes, not just its owner's
  // permissions, and never takes the SUPERADMIN fast-path (P1-1). A refusal is
  // audited (F-58).
  if (!(isSuperadmin(guard.access) && guard.grantedScopes === null)) {
    const conferred = await permissionKeysForRoles(roleIds);
    const conferrable = conferrablePermissions(
      roleHeldPermissions(guard.access),
      guard.grantedScopes,
    );
    const unheld = unheldPermissionKeys(conferrable, conferred);
    if (unheld.length > 0) {
      const requested = boundedRequestList(roleIds);
      return refuseUnconferrable(guard, request, {
        action: "group_roles_add",
        organizationId: group.organization_id,
        unheld,
        metadata: {
          groupId: id,
          key: group.key,
          requestedRoleIds: requested.ids,
          requestedRoleCount: requested.count,
        },
      });
    }
  }

  // ADR-0003: a role carrying a Voice operator key is held one person at a
  // time, so no group bundles it, whoever asks (super admins included).
  const operatorRoles = await rolesCarryingOperatorKeys(roleIds);
  if (operatorRoles.length > 0) {
    return refuseOperatorKeyPlacement(guard, request, {
      action: "group_roles_add",
      organizationId: group.organization_id,
      problem: "voice_operator_role_in_group",
      metadata: { groupId: id, key: group.key, roleIds: operatorRoles },
    });
  }

  // Review #218: the row carries the org of both ends; the composite FKs
  // (migration 0005) reject a role from any other org even if the same-org
  // check above were bypassed.
  // F-38: `ON CONFLICT DO NOTHING ... RETURNING` yields only the rows this
  // insert created, and that — not the requested `roleIds` — is what the
  // audit records, so re-bundling a role the group already confers is not
  // logged as a new grant.
  const inserted = await db
    .insertInto("app_group_roles")
    .values(
      roleIds.map((roleId) => ({
        group_id: id,
        role_id: roleId,
        organization_id: group.organization_id,
      })),
    )
    .onConflict((oc) => oc.doNothing())
    .returning("role_id")
    .execute();

  // A request that bundled nothing new is still audited (`added: []`): every
  // 200 from this route leaves exactly one row recording the attempt.
  await auditOrgAction("admin.group.roles_changed", "success", {
    request,
    actorBetterAuthUserId: guard.betterAuthUserId,
    organizationId: group.organization_id,
    metadata: { groupId: id, key: group.key, added: inserted.map((r) => r.role_id).sort() },
  });

  return NextResponse.json({ ok: true, roleIds: await currentRoleIds(id) });
});

/**
 * DELETE /api/administrator/groups/[id]/roles
 *
 * Detach roles from the group. Body: same `{ roleIds: string[] }`. Caller MUST
 * hold `admin.groups.assign`.
 *
 * Carries the SAME AUTHZ-3 subset test as POST, measured against the REMOVED
 * roles (REVOKE-1 — 403 `forbidden` and an `admin.permission.conferral_denied`
 * row, F-58).
 */
export const DELETE = withAdminRoute(async function DELETE(
  request: NextRequest,
  ctx: RouteContext,
) {
  const guard = await requireAdminPermission(request, "admin.groups.assign");
  if (isAdminPermissionDenial(guard)) return guard.response;

  const limited = enforceRateLimit(
    "admin.groups.assign",
    guard.betterAuthUserId,
    DEFAULT_ADMIN_MUTATION_LIMIT,
    request,
    guard.requestId,
  );
  if (limited) return limited;

  const { id } = await ctx.params;
  if (!isUuid(id)) return adminErrorResponse("invalid_id", 400, request);

  let json: unknown;
  try {
    json = await request.json();
  } catch {
    return adminErrorResponse("invalid_body", 400, request);
  }
  const parsed = idsSchema.safeParse(json);
  if (!parsed.success) return adminErrorResponse("invalid_body", 400, request);

  const group = await loadGroup(id);
  if (!group || !canAccessOrg(guard.access, group.organization_id)) {
    return adminErrorResponse("not_found", 404, request);
  }

  // REVOKE-1 (symmetry): the AUTHZ-3 guard on POST bounds what a delegated
  // admin may BUNDLE into a group; until now it bounded nothing on the way out,
  // so the grant path and the revoke path disagreed about who is trusted with a
  // role. Group roles confer their permissions to every member (ADR-0002), so
  // detaching one is a mutation of authority the actor may not hold — and on a
  // deployment that models administrative authority as a group, an admin
  // holding only `admin.groups.assign` could dismantle it with one DELETE and
  // never put it back, since AUTHZ-3 forbids conferring what you lack.
  // Measured against the roles named in the body, exactly as POST measures
  // them, so the two directions cannot drift. A bearer credential is bounded by
  // its scopes and never takes the SUPERADMIN fast-path (P1-1). A refusal is
  // audited (F-58).
  if (!(isSuperadmin(guard.access) && guard.grantedScopes === null)) {
    const conferred = await permissionKeysForRoles(parsed.data.roleIds);
    const conferrable = conferrablePermissions(
      roleHeldPermissions(guard.access),
      guard.grantedScopes,
    );
    const unheld = unheldPermissionKeys(conferrable, conferred);
    if (unheld.length > 0) {
      const requested = boundedRequestList(parsed.data.roleIds);
      return refuseUnconferrable(guard, request, {
        action: "group_roles_remove",
        organizationId: group.organization_id,
        unheld,
        metadata: {
          groupId: id,
          key: group.key,
          requestedRoleIds: requested.ids,
          requestedRoleCount: requested.count,
        },
      });
    }
  }

  // F-38: the audit used to record `parsed.data.roleIds` verbatim — duplicates
  // included, and roles the group never bundled (a no-op here) reported as
  // removed. `RETURNING` names exactly the rows this delete took away.
  const deleted = await db
    .deleteFrom("app_group_roles")
    .where("group_id", "=", id)
    .where("role_id", "in", parsed.data.roleIds)
    .returning("role_id")
    .execute();

  await auditOrgAction("admin.group.roles_changed", "success", {
    request,
    actorBetterAuthUserId: guard.betterAuthUserId,
    organizationId: group.organization_id,
    metadata: { groupId: id, key: group.key, removed: deleted.map((r) => r.role_id).sort() },
  });

  return NextResponse.json({ ok: true, roleIds: await currentRoleIds(id) });
});

/**
 * PATCH /api/administrator/groups/[id]/roles
 *
 * F-38: the Roles editor's save, in ONE request. Body
 * `{ add?: string[], remove?: string[] }` (role ids; at least one, and none on
 * both sides), applied in one transaction, so a save lands whole or not at
 * all. The editor used to send a POST and then a DELETE, and a DELETE refused
 * after its POST had landed left the bundled role conferred on every member.
 * Caller MUST hold `admin.groups.assign`.
 *
 * Every guard runs before anything is written, as on POST and DELETE: each
 * role to add must belong to the group's org (404 `role_not_found`), and a
 * non-SUPERADMIN, or any bearer credential (P1-1), may add or remove only
 * roles whose conferred permissions they hold (AUTHZ-3 / REVOKE-1: 403 and an
 * `admin.permission.conferral_denied` row naming the direction, F-58). Both
 * sets are judged against the actor's authority as this request found it, so
 * swapping the role the actor's own `admin.groups.assign` comes through for an
 * equivalent one succeeds. REVOKE-2 does not apply: it counts direct
 * assignments only (see `DELETE /groups/[id]`).
 *
 * One `admin.group.roles_changed` row records the delta applied, read from
 * `RETURNING`. POST and DELETE keep working for API clients.
 */
export const PATCH = withAdminRoute(async function PATCH(request: NextRequest, ctx: RouteContext) {
  const guard = await requireAdminPermission(request, "admin.groups.assign");
  if (isAdminPermissionDenial(guard)) return guard.response;

  const limited = enforceRateLimit(
    "admin.groups.assign",
    guard.betterAuthUserId,
    DEFAULT_ADMIN_MUTATION_LIMIT,
    request,
    guard.requestId,
  );
  if (limited) return limited;

  const { id } = await ctx.params;
  if (!isUuid(id)) return adminErrorResponse("invalid_id", 400, request);

  let json: unknown;
  try {
    json = await request.json();
  } catch {
    return adminErrorResponse("invalid_body", 400, request);
  }
  const parsed = patchSchema.safeParse(json);
  if (!parsed.success) return adminErrorResponse("invalid_body", 400, request);
  const { add, remove } = parsed.data;

  const group = await loadGroup(id);
  if (!group || !canAccessOrg(guard.access, group.organization_id)) {
    return adminErrorResponse("not_found", 404, request);
  }

  // Every role to ADD must exist AND belong to the group's own org, as on
  // POST (`add` is already deduplicated). A removal names no such rule: a
  // role the group does not bundle removes nothing, as on DELETE.
  if (add.length > 0) {
    const roles = await db
      .selectFrom("app_roles")
      .select(["id", "organization_id"])
      .where("id", "in", add)
      .execute();
    if (roles.filter((r) => r.organization_id === group.organization_id).length !== add.length) {
      return adminErrorResponse("role_not_found", 404, request);
    }
  }

  // AUTHZ-3 (add) and REVOKE-1 (remove), each measured against the roles the
  // body names, exactly as POST and DELETE measure them.
  if (!(isSuperadmin(guard.access) && guard.grantedScopes === null)) {
    const conferrable = conferrablePermissions(
      roleHeldPermissions(guard.access),
      guard.grantedScopes,
    );
    const sides = [
      ["group_roles_add", add],
      ["group_roles_remove", remove],
    ] as const;
    for (const [action, roleIds] of sides) {
      if (roleIds.length === 0) continue;
      const unheld = unheldPermissionKeys(conferrable, await permissionKeysForRoles(roleIds));
      if (unheld.length > 0) {
        const requested = boundedRequestList(roleIds);
        return refuseUnconferrable(guard, request, {
          action,
          organizationId: group.organization_id,
          unheld,
          metadata: {
            groupId: id,
            key: group.key,
            requestedRoleIds: requested.ids,
            requestedRoleCount: requested.count,
          },
        });
      }
    }
  }

  // ADR-0003, as on POST: no group bundles a role carrying an operator key.
  const operatorRoles = await rolesCarryingOperatorKeys(add);
  if (operatorRoles.length > 0) {
    return refuseOperatorKeyPlacement(guard, request, {
      action: "group_roles_add",
      organizationId: group.organization_id,
      problem: "voice_operator_role_in_group",
      metadata: { groupId: id, key: group.key, roleIds: operatorRoles },
    });
  }

  const outcome = await db.transaction().execute(async (trx) => {
    // Review #218: the composite FKs (migration 0005) reject a role from any
    // other org even if the same-org check above were bypassed.
    const inserted =
      add.length > 0
        ? await trx
            .insertInto("app_group_roles")
            .values(
              add.map((roleId) => ({
                group_id: id,
                role_id: roleId,
                organization_id: group.organization_id,
              })),
            )
            .onConflict((oc) => oc.doNothing())
            .returning("role_id")
            .execute()
        : [];
    const deleted =
      remove.length > 0
        ? await trx
            .deleteFrom("app_group_roles")
            .where("group_id", "=", id)
            .where("role_id", "in", remove)
            .returning("role_id")
            .execute()
        : [];
    return { inserted, deleted, roleIds: await currentRoleIds(id, trx) };
  });

  await auditOrgAction("admin.group.roles_changed", "success", {
    request,
    actorBetterAuthUserId: guard.betterAuthUserId,
    organizationId: group.organization_id,
    metadata: {
      groupId: id,
      key: group.key,
      added: outcome.inserted.map((r) => r.role_id).sort(),
      removed: outcome.deleted.map((r) => r.role_id).sort(),
    },
  });

  return NextResponse.json({ ok: true, roleIds: outcome.roleIds });
});
