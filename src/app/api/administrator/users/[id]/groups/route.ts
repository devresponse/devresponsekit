import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { z } from "zod";
import { db } from "@/db/database";
import { auditOrgAction } from "@/lib/admin/audit-helpers.server";
import { adminErrorResponse } from "@/lib/http/errors.server";
import { isAdminPermissionDenial, requireAdminPermission } from "@/lib/admin/permissions.server";
import { DEFAULT_ADMIN_MUTATION_LIMIT, enforceRateLimit } from "@/lib/http/rate-limit.server";
import {
  canAccessOrg,
  isSuperadmin,
  resolveOrgScope,
  userIsGrantEligible,
} from "@/lib/admin/access-scope.server";
import {
  permissionKeysForGroup,
  conferrablePermissions,
  unheldPermissionKeys,
} from "@/lib/admin/grantable-permissions.server";
import { refuseUnconferrable } from "@/lib/admin/refusals.server";
import { isResolvedUserResponse, resolveTargetUser } from "@/lib/admin/user-target.server";
import { withAdminRoute } from "@/lib/http/route-handler.server";
import { UUID_RE } from "@/lib/uuid";
import { roleHeldPermissions } from "@/lib/auth-status";

export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ id: string }> };

const bodySchema = z.object({ groupId: z.string().regex(UUID_RE) }).strict();

/**
 * GET /api/administrator/users/[id]/groups
 *
 * The groups the target user belongs to, confined to the actor's org scope
 * (a foreign org's groups never appear). Caller MUST hold `admin.groups.read`.
 */
export const GET = withAdminRoute(async function GET(request: NextRequest, ctx: RouteContext) {
  const guard = await requireAdminPermission(request, "admin.groups.read");
  if (isAdminPermissionDenial(guard)) return guard.response;

  const { id } = await ctx.params;
  const target = await resolveTargetUser(id, guard.access);
  if (isResolvedUserResponse(target)) return target;

  const scope = resolveOrgScope(guard.access);
  if (!scope) return NextResponse.json({ groups: [] });

  let base = db
    .selectFrom("app_group_memberships as gm")
    .innerJoin("app_groups as g", "g.id", "gm.group_id")
    .where("gm.app_user_id", "=", target.appUserId);
  if (scope.kind === "org") {
    base = base.where("g.organization_id", "=", scope.organizationId);
  }
  const groups = await base
    .select([
      "g.id as id",
      "g.organization_id as organization_id",
      "g.key as key",
      "g.name as name",
    ])
    .orderBy("g.key", "asc")
    .execute();

  return NextResponse.json({ groups });
});

/** Loads a group's id + org for the membership-mutation guards. */
async function loadGroup(groupId: string) {
  return db
    .selectFrom("app_groups")
    .select(["id", "organization_id", "key"])
    .where("id", "=", groupId)
    .executeTakeFirst();
}

/**
 * POST /api/administrator/users/[id]/groups
 *
 * Add the target user to a group. Body: `{ groupId }`. The group must be in
 * the actor's scope and the user must hold an active membership in the
 * group's org (F-154, `userIsGrantEligible`; 404 `user_not_found` otherwise).
 * Caller MUST hold `admin.groups.assign`.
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
  const target = await resolveTargetUser(id, guard.access);
  if (isResolvedUserResponse(target)) return target;

  let json: unknown;
  try {
    json = await request.json();
  } catch {
    return adminErrorResponse("invalid_body", 400, request);
  }
  const parsed = bodySchema.safeParse(json);
  if (!parsed.success) return adminErrorResponse("invalid_body", 400, request);

  const group = await loadGroup(parsed.data.groupId);
  if (!group || !canAccessOrg(guard.access, group.organization_id)) {
    return adminErrorResponse("group_not_found", 404, request);
  }

  // Privilege-escalation guard (AUTHZ-3): group membership confers the union
  // of the group's roles' permissions to the member (ADR-0002), so a
  // non-SUPERADMIN may only add a user to a group whose conferred permissions
  // are a subset of their own — otherwise an org admin could add themselves
  // (or anyone) to a more-authoritative group and escalate. Mirrors the
  // role-attach guard in groups/[id]/roles.
  // A bearer credential is bounded by its scopes, not just its owner's
  // permissions, and never takes the SUPERADMIN fast-path (P1-1). A refusal is
  // audited (F-58) under the action name of its group-centric twin.
  if (!(isSuperadmin(guard.access) && guard.grantedScopes === null)) {
    const conferred = await permissionKeysForGroup(group.id);
    const conferrable = conferrablePermissions(
      roleHeldPermissions(guard.access),
      guard.grantedScopes,
    );
    const unheld = unheldPermissionKeys(conferrable, conferred);
    if (unheld.length > 0) {
      return refuseUnconferrable(guard, request, {
        action: "group_members_add",
        organizationId: group.organization_id,
        unheld,
        appUserId: target.appUserId,
        email: target.primaryEmail,
        metadata: { groupId: group.id, key: group.key },
      });
    }
  }

  // F-154: the shared grant rule, an ACTIVE membership in the group's org, as
  // the docstring always said. It used to ask `userHasMembershipInOrg`, the
  // any-status REACH predicate, so a pending, blocked or suspended member
  // could be added here while the group page refused the same add.
  if (!(await userIsGrantEligible(target.appUserId, group.organization_id))) {
    return adminErrorResponse("user_not_found", 404, request);
  }

  await db
    .insertInto("app_group_memberships")
    .values({ group_id: group.id, app_user_id: target.appUserId })
    .onConflict((oc) => oc.doNothing())
    .execute();

  await auditOrgAction("admin.group.members_added", "success", {
    request,
    actorBetterAuthUserId: guard.betterAuthUserId,
    organizationId: group.organization_id,
    appUserId: target.appUserId,
    metadata: { groupId: group.id, key: group.key, appUserIds: [target.appUserId] },
  });

  return NextResponse.json({ ok: true }, { status: 201 });
});

/**
 * DELETE /api/administrator/users/[id]/groups
 *
 * Remove the target user from a group. Body: `{ groupId }`. Caller MUST hold
 * `admin.groups.assign`.
 *
 * Carries the SAME AUTHZ-3 subset test as POST, measured against the authority
 * the removal takes away (REVOKE-1 — 403 `forbidden` and an
 * `admin.permission.conferral_denied` row, F-58).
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
  const target = await resolveTargetUser(id, guard.access);
  if (isResolvedUserResponse(target)) return target;

  let json: unknown;
  try {
    json = await request.json();
  } catch {
    return adminErrorResponse("invalid_body", 400, request);
  }
  const parsed = bodySchema.safeParse(json);
  if (!parsed.success) return adminErrorResponse("invalid_body", 400, request);

  const group = await loadGroup(parsed.data.groupId);
  if (!group || !canAccessOrg(guard.access, group.organization_id)) {
    return adminErrorResponse("group_not_found", 404, request);
  }

  // REVOKE-1 (symmetry): the user-centric twin of the group-members DELETE
  // guard. POST refuses to let a non-SUPERADMIN ADD anyone to a group that
  // confers more than they hold; removing that member destroys the same
  // authority, so the same subset test bounds it. Otherwise an admin holding
  // only `admin.groups.assign` could strip a high-authority group membership
  // they were never trusted to grant, with no way to restore it (AUTHZ-3
  // forbids re-conferring what you lack). A bearer credential is bounded by its
  // scopes and never takes the SUPERADMIN fast-path (P1-1). A refusal is
  // audited (F-58).
  if (!(isSuperadmin(guard.access) && guard.grantedScopes === null)) {
    const conferred = await permissionKeysForGroup(group.id);
    const conferrable = conferrablePermissions(
      roleHeldPermissions(guard.access),
      guard.grantedScopes,
    );
    const unheld = unheldPermissionKeys(conferrable, conferred);
    if (unheld.length > 0) {
      return refuseUnconferrable(guard, request, {
        action: "group_members_remove",
        organizationId: group.organization_id,
        unheld,
        appUserId: target.appUserId,
        email: target.primaryEmail,
        metadata: { groupId: group.id, key: group.key },
      });
    }
  }

  await db
    .deleteFrom("app_group_memberships")
    .where("group_id", "=", group.id)
    .where("app_user_id", "=", target.appUserId)
    .execute();

  await auditOrgAction("admin.group.members_removed", "success", {
    request,
    actorBetterAuthUserId: guard.betterAuthUserId,
    organizationId: group.organization_id,
    appUserId: target.appUserId,
    metadata: { groupId: group.id, key: group.key, appUserIds: [target.appUserId] },
  });

  return NextResponse.json({ ok: true });
});
