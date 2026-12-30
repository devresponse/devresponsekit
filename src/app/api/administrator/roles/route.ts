import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { sql } from "kysely";
import { isPlanRole } from "@/lib/plans/plan-role";
import { createRoleSchema } from "@/lib/validation/roles";
import { db } from "@/db/database";
import { isForeignKeyViolation, isUniqueViolation } from "@/db/pg-errors";
import { auditRoleAction } from "@/lib/admin/audit-helpers.server";
import { adminErrorResponse } from "@/lib/http/errors.server";
import {
  likeContains,
  applySortAndPagination,
  buildListResponse,
  executeListWithTotal,
  filterValues,
  parseListQuery,
  windowTotalColumn,
} from "@/lib/admin/list-query.server";
import { isAdminPermissionDenial, requireAdminPermission } from "@/lib/admin/permissions.server";
import { DEFAULT_ADMIN_MUTATION_LIMIT, enforceRateLimit } from "@/lib/http/rate-limit.server";
import { refuseWithoutCrossOrgReach } from "@/lib/admin/refusals.server";
import { canAccessOrg, hasCrossOrgReach, resolveOrgScope } from "@/lib/admin/access-scope.server";
import { withAdminRoute } from "@/lib/http/route-handler.server";

export const dynamic = "force-dynamic";

/**
 * GET /api/administrator/roles
 *
 * Paginated list of `app_roles` rows with permission/member counts.
 * Returns the uniform `ListResponse` envelope from §5.1.
 *
 * Filters:
 *   - `organization` — UUID of organization (use the literal "global"
 *     to filter to roles where `organization_id IS NULL`). Any other value
 *     is a 400 (F-63); it used to be dropped, which listed every org's roles.
 *     Repeat it to list several orgs' roles (F-154).
 *   - `scope` — `global` or `org`.
 *   - `permission` — permission key; returns roles holding that key.
 *     Like `scope`, it may repeat and matches any of its values (F-74).
 *
 * `q` matches case-insensitively against `key`, `name` and the owning
 * organization's name. F-41: the superadmin role picker searches here, and
 * when every org holds an `admin` role, searching `admin` cannot single out
 * one org's; typing the org's name lists that org's roles, as the picker's
 * old client-side filter (over the first 200 roles only) did.
 *
 * Caller MUST hold `admin.roles.read`.
 */
const SCOPE_GLOBAL = "global";

export const GET = withAdminRoute(async function GET(request: NextRequest) {
  const guard = await requireAdminPermission(request, "admin.roles.read");
  if (isAdminPermissionDenial(guard)) return guard.response;

  const query = parseListQuery(request.nextUrl.searchParams, {
    allowedSortFields: [
      "key",
      "name",
      "created_at",
      "permission_count",
      "member_count",
      "organization_name",
    ],
    allowedFilters: ["organization", "scope", "permission"],
    uuidFilters: { organization: [SCOPE_GLOBAL] },
    defaultSort: [{ field: "key", direction: "asc" }],
    defaultPageSize: 25,
    maxPageSize: 200,
  });

  // LEFT JOIN so each role carries its owning org's name. Global roles have
  // `organization_id IS NULL`, so the joined name is null for them. 1:1 on the
  // org PK, so the row count (reused for the COUNT(*) total) is unchanged.
  let base = db
    .selectFrom("app_roles as r")
    .leftJoin("app_organizations as o", "o.id", "r.organization_id");

  // May be repeated (the documented `explode` form), as on `GET /groups`: the
  // user-detail role picker names the target user's orgs this way (F-154). A
  // repeated value used to be dropped, which listed every org's roles.
  const orgFilter = query.filters.organization;
  const orgValues =
    typeof orgFilter === "string" ? [orgFilter] : Array.isArray(orgFilter) ? orgFilter : [];
  if (orgValues.length > 0) {
    const orgIds = orgValues.filter((value) => value !== SCOPE_GLOBAL);
    const includeGlobal = orgIds.length < orgValues.length;
    base = base.where((eb) =>
      eb.or([
        ...(includeGlobal ? [eb("r.organization_id", "is", null)] : []),
        ...(orgIds.length > 0 ? [eb("r.organization_id", "in", orgIds)] : []),
      ]),
    );
  }

  // A repeated `scope` or `permission` used to be dropped, which listed every
  // role (F-74). Both scopes together match every role, as neither does.
  const scopes = new Set(filterValues(query, "scope"));
  if (scopes.has("global") !== scopes.has("org")) {
    base = base.where("r.organization_id", scopes.has("global") ? "is" : "is not", null);
  }

  const permKeys = filterValues(query, "permission").filter((key) => key.length <= 200);
  if (permKeys.length > 0) {
    base = base.where((eb) =>
      eb.exists(
        eb
          .selectFrom("app_role_permissions as rp")
          .innerJoin("app_permissions as p", "p.id", "rp.permission_id")
          .select(sql`1`.as("one"))
          .whereRef("rp.role_id", "=", "r.id")
          .where("p.key", "in", permKeys),
      ),
    );
  }

  if (query.q) {
    const like = likeContains(query.q);
    base = base.where((eb) =>
      eb.or([eb("r.key", "ilike", like), eb("r.name", "ilike", like), eb("o.name", "ilike", like)]),
    );
  }

  // ADR-0001: an org admin sees only roles owned by their org; global
  // roles (organization_id IS NULL) are SUPERADMIN-only. A null scope (org
  // admin with no resolvable org) yields an empty list, never "all".
  const scope = resolveOrgScope(guard.access);
  if (!scope) {
    return NextResponse.json(buildListResponse([], 0, query));
  }
  if (scope.kind === "org") {
    base = base.where("r.organization_id", "=", scope.organizationId);
  }

  // Precompute the permission / member counts as GROUPed derived tables and
  // LEFT JOIN them, instead of correlated scalar sub-selects (P2-17). With a
  // sub-select aliased as a sort field, `ORDER BY permission_count` forces
  // Postgres to evaluate the count for EVERY matching role, sort the whole
  // set, then LIMIT — O(rows) sub-select runs on a superadmin's deep grid,
  // compounding the `count(*) over()` materialization. The grouped join lets
  // the planner hash-aggregate each table once. Each derived table is unique
  // on the role id (GROUP BY role_id), so the join stays 1:1 and the
  // `count(*)` total (computed below on the join-free `base`) is unchanged.
  const withCounts = base
    .leftJoin(
      (eb) =>
        eb
          .selectFrom("app_role_permissions")
          .select(["role_id", sql<string>`count(*)`.as("c")])
          .groupBy("role_id")
          .as("rpc"),
      (join) => join.onRef("rpc.role_id", "=", "r.id"),
    )
    .leftJoin(
      (eb) =>
        eb
          .selectFrom("app_user_roles")
          .select(["role_id", sql<string>`count(distinct app_user_id)`.as("c")])
          .groupBy("role_id")
          .as("urc"),
      (join) => join.onRef("urc.role_id", "=", "r.id"),
    );

  const itemsQuery = applySortAndPagination(
    withCounts.select([
      "r.id",
      "r.organization_id",
      "o.name as organization_name",
      "r.key",
      "r.name",
      "r.description",
      "r.created_at",
      sql<string>`coalesce(${sql.ref("rpc.c")}, 0)`.as("permission_count"),
      sql<string>`coalesce(${sql.ref("urc.c")}, 0)`.as("member_count"),
    ]),
    query,
  );

  const { items, total } = await executeListWithTotal(
    itemsQuery.select(windowTotalColumn()),
    base.select(sql<string>`count(*)`.as("total")),
    query,
  );

  const normalised = items.map((row) => ({
    id: row.id,
    organization_id: row.organization_id,
    organization_name: row.organization_name ?? null,
    key: row.key,
    name: row.name,
    description: row.description,
    created_at: row.created_at,
    permission_count: Number(row.permission_count ?? 0),
    member_count: Number(row.member_count ?? 0),
  }));

  return NextResponse.json(buildListResponse(normalised, total, query));
});

/**
 * POST /api/administrator/roles
 *
 * Creates a new application role. Caller MUST hold `admin.roles.create`.
 *
 *   - `(organization_id, key)` is unique by DB constraint.
 *   - Global keys (`organization_id IS NULL`) must additionally be
 *     globally unique. That constraint treats NULLs as distinct, so they
 *     have their own partial unique index (`idx_app_roles_global_key`,
 *     migration 0007, F-97); the SELECT below only answers the common
 *     sequential duplicate without an exception.
 *   - An `organizationId` that names no org is a 404 `organization_not_found`.
 */

export const POST = withAdminRoute(async function POST(request: NextRequest) {
  const guard = await requireAdminPermission(request, "admin.roles.create");
  if (isAdminPermissionDenial(guard)) return guard.response;

  const limited = enforceRateLimit(
    "admin.roles.create",
    guard.betterAuthUserId,
    DEFAULT_ADMIN_MUTATION_LIMIT,
    request,
    guard.requestId,
  );
  if (limited) return limited;

  let json: unknown;
  try {
    json = await request.json();
  } catch {
    return adminErrorResponse("invalid_body", 400, request);
  }
  const parsed = createRoleSchema.safeParse(json);
  if (!parsed.success) {
    return adminErrorResponse("invalid_body", 400, request);
  }
  const input = parsed.data;
  const orgId = input.organizationId ?? null;

  // ADR-0001: an org admin may create roles ONLY within their own org —
  // never a global role and never another org's. SUPERADMIN bypasses.
  // MACHINE-2: `hasCrossOrgReach`, not `isSuperadmin` — an ORG-BOUND bearer
  // credential never takes the SUPERADMIN bypass on a platform-wide action,
  // even when its owner is a global superuser.
  if (!hasCrossOrgReach(guard.access) && (orgId === null || !canAccessOrg(guard.access, orgId))) {
    return refuseWithoutCrossOrgReach(guard, request, "role_create", {
      requestedGlobal: orgId === null,
    });
  }

  // ADR-0006: a tier's own key. Only `PUT /api/v1/organizations/{id}/plan` makes one.
  if (isPlanRole({ organization_id: orgId, key: input.key })) {
    return adminErrorResponse("plan_role_read_only", 409, request);
  }

  // Fast path for a global key that is already taken. Two concurrent creates
  // both pass it; the partial unique index then refuses the loser's insert
  // with a 23505, answered below with the same 409 (F-97).
  if (orgId === null) {
    const dup = await db
      .selectFrom("app_roles")
      .select(["id"])
      .where("organization_id", "is", null)
      .where("key", "=", input.key)
      .executeTakeFirst();
    if (dup) {
      return adminErrorResponse("key_taken", 409, request);
    }
  }

  let inserted: { id: string; key: string };
  try {
    inserted = await db
      .insertInto("app_roles")
      .values({
        organization_id: orgId,
        key: input.key,
        name: input.name,
        description: input.description ?? null,
      })
      .returning(["id", "key"])
      .executeTakeFirstOrThrow();
  } catch (err) {
    // Catches the org-scoped (organization_id, key) uniqueness violation and
    // the global-key index's (a race the SELECT above cannot see, F-97).
    // F-132: both checks read the SQLSTATE and constraint, never the
    // (translatable) message.
    if (
      isUniqueViolation(err, "app_roles_organization_id_key_key") ||
      isUniqueViolation(err, "idx_app_roles_global_key")
    ) {
      return adminErrorResponse("key_taken", 409, request);
    }
    // F-63 (#95): an organizationId naming no org (a deleted one, say). It was
    // a 500; the groups create answers the same 404.
    if (isForeignKeyViolation(err, "app_roles_organization_id_fkey")) {
      return adminErrorResponse("organization_not_found", 404, request);
    }
    throw err;
  }

  await auditRoleAction("admin.role.created", "success", {
    request,
    actorBetterAuthUserId: guard.betterAuthUserId,
    organizationId: orgId,
    metadata: { roleId: inserted.id, key: inserted.key },
  });

  return NextResponse.json({ ok: true, id: inserted.id, key: inserted.key }, { status: 201 });
});
