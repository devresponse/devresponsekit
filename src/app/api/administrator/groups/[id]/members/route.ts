import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { sql } from "kysely";
import { z } from "zod";
import { db } from "@/db/database";
import { auditOrgAction } from "@/lib/admin/audit-helpers.server";
import { adminErrorResponse } from "@/lib/http/errors.server";
import {
  likeContains,
  applySortAndPagination,
  buildListResponse,
  parseListQuery,
} from "@/lib/admin/list-query.server";
import { isAdminPermissionDenial, requireAdminPermission } from "@/lib/admin/permissions.server";
import { DEFAULT_ADMIN_MUTATION_LIMIT, enforceRateLimit } from "@/lib/http/rate-limit.server";
import { canAccessOrg, grantEligibleUserIds, isSuperadmin } from "@/lib/admin/access-scope.server";
import {
  permissionKeysForGroup,
  conferrablePermissions,
  unheldPermissionKeys,
} from "@/lib/admin/grantable-permissions.server";
import { boundedRequestList, refuseUnconferrable } from "@/lib/admin/refusals.server";
import { isUuid } from "@/lib/admin/user-target.server";
import { withAdminRoute } from "@/lib/http/route-handler.server";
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

/**
 * GET /api/administrator/groups/[id]/members
 *
 * Paginated users in the group. Caller MUST hold `admin.groups.read`.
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

  const query = parseListQuery(request.nextUrl.searchParams, {
    allowedSortFields: ["primary_email", "display_name", "created_at"],
    defaultSort: [{ field: "primary_email", direction: "asc" }],
    defaultPageSize: 25,
    maxPageSize: 200,
  });

  let base = db
    .selectFrom("app_group_memberships as gm")
    .innerJoin("app_users as u", "u.id", "gm.app_user_id")
    .where("gm.group_id", "=", id);
  if (query.q) {
    const like = likeContains(query.q);
    base = base.where((eb) =>
      eb.or([eb("u.primary_email", "ilike", like), eb("u.display_name", "ilike", like)]),
    );
  }

  const itemsQuery = applySortAndPagination(
    base.select([
      "u.id as app_user_id",
      "u.primary_email as primary_email",
      "u.display_name as display_name",
      "u.status as status",
      "gm.created_at as created_at",
    ]),
    query,
    // F-41: the rows carry no `id`; a user is in a group once (the PK is
    // (group_id, app_user_id)), so the user id is the unique tiebreaker.
    ["app_user_id"],
  );

  const [items, totalRow] = await Promise.all([
    itemsQuery.execute(),
    base.select(sql<string>`count(*)`.as("total")).executeTakeFirst(),
  ]);

  return NextResponse.json(buildListResponse(items, Number(totalRow?.total ?? 0), query));
});

/**
 * Review #70: `appUserIds` are `app_users.id` PRIMARY KEYS. The old
 * `/^[0-9a-f-]{36}$/i` pattern only counted characters, so a 36-character
 * run of hyphens passed validation and reached `where("app_user_id", "in", …)`
 * against a `uuid` column — Postgres 22P02, surfaced as an opaque 500 rather
 * than a 400. Validate with the shared `isUuid` (`UUID_RE`) so body ids and
 * path ids accept exactly the same shape.
 */
const idsSchema = z
  .object({
    appUserIds: z.array(z.string().refine(isUuid, "invalid_uuid")).min(1).max(500),
  })
  .strict();

/**
 * POST /api/administrator/groups/[id]/members
 *
 * Add users to the group. Body: `{ appUserIds: string[] }`. A user may only
 * be added if they hold an ACTIVE membership in the group's org (F-154,
 * `grantEligibleUserIds`) — any other id is silently dropped, never added
 * (ADR-0001/0002), and 404 `user_not_found` when none is left. Caller MUST
 * hold `admin.groups.assign`.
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

  // Privilege-escalation guard (AUTHZ-3): group membership confers the union
  // of the group's roles' permissions to every member (ADR-0002), so a
  // non-SUPERADMIN may only add members to a group whose conferred permissions
  // are a subset of their own. Mirrors the role-attach guard in
  // groups/[id]/roles; checked per-group, so it covers the whole batch.
  // A bearer credential is bounded by its scopes, not just its owner's
  // permissions, and never takes the SUPERADMIN fast-path (P1-1). A refusal is
  // audited (F-58).
  if (!(isSuperadmin(guard.access) && guard.grantedScopes === null)) {
    const conferred = await permissionKeysForGroup(group.id);
    const conferrable = conferrablePermissions(
      roleHeldPermissions(guard.access),
      guard.grantedScopes,
    );
    const unheld = unheldPermissionKeys(conferrable, conferred);
    if (unheld.length > 0) {
      const requested = boundedRequestList(parsed.data.appUserIds);
      return refuseUnconferrable(guard, request, {
        action: "group_members_add",
        organizationId: group.organization_id,
        unheld,
        metadata: {
          groupId: id,
          key: group.key,
          requestedAppUserIds: requested.ids,
          requestedAppUserCount: requested.count,
        },
      });
    }
  }

  // Confine to users who are ACTIVE members of the group's org: the grant rule
  // every grant path shares (F-154), asked here for the whole batch.
  const eligibleIds = await grantEligibleUserIds(group.organization_id, parsed.data.appUserIds);
  if (eligibleIds.length === 0) {
    return adminErrorResponse("user_not_found", 404, request);
  }

  await db
    .insertInto("app_group_memberships")
    .values(eligibleIds.map((appUserId) => ({ group_id: id, app_user_id: appUserId })))
    .onConflict((oc) => oc.doNothing())
    .execute();

  await auditOrgAction("admin.group.members_added", "success", {
    request,
    actorBetterAuthUserId: guard.betterAuthUserId,
    organizationId: group.organization_id,
    metadata: { groupId: id, key: group.key, appUserIds: eligibleIds },
  });

  return NextResponse.json({ ok: true, added: eligibleIds.length });
});

/**
 * DELETE /api/administrator/groups/[id]/members
 *
 * Remove users from the group. Body: same `{ appUserIds: string[] }`. Caller
 * MUST hold `admin.groups.assign`.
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

  // REVOKE-1 (symmetry): membership in this group confers the union of its
  // roles' permissions (ADR-0002), so REMOVING a member destroys exactly the
  // authority POST's AUTHZ-3 guard refuses to let an unentitled admin confer.
  // Applied to the revoke direction too, the two sides now agree about who is
  // trusted with this group: an admin who could not add a member to a
  // high-authority group may not strip one out of it either — which, on a
  // deployment that models administrative authority as a group, is the same
  // one-request lockout the role-detach twin above refuses. Checked per-GROUP,
  // so it covers the whole batch. A bearer credential is bounded by its scopes
  // and never takes the SUPERADMIN fast-path (P1-1). A refusal is audited (F-58).
  if (!(isSuperadmin(guard.access) && guard.grantedScopes === null)) {
    const conferred = await permissionKeysForGroup(group.id);
    const conferrable = conferrablePermissions(
      roleHeldPermissions(guard.access),
      guard.grantedScopes,
    );
    const unheld = unheldPermissionKeys(conferrable, conferred);
    if (unheld.length > 0) {
      const requested = boundedRequestList(parsed.data.appUserIds);
      return refuseUnconferrable(guard, request, {
        action: "group_members_remove",
        organizationId: group.organization_id,
        unheld,
        metadata: {
          groupId: id,
          key: group.key,
          requestedAppUserIds: requested.ids,
          requestedAppUserCount: requested.count,
        },
      });
    }
  }

  await db
    .deleteFrom("app_group_memberships")
    .where("group_id", "=", id)
    .where("app_user_id", "in", parsed.data.appUserIds)
    .execute();

  await auditOrgAction("admin.group.members_removed", "success", {
    request,
    actorBetterAuthUserId: guard.betterAuthUserId,
    organizationId: group.organization_id,
    metadata: { groupId: id, key: group.key, appUserIds: parsed.data.appUserIds },
  });

  return NextResponse.json({ ok: true, removed: parsed.data.appUserIds.length });
});
