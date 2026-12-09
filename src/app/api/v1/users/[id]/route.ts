import type { NextRequest } from "next/server";
import { db } from "@/db/database";
import { requireApiPermission } from "@/lib/api-auth/v1-guard.server";
import { canAccessUser } from "@/lib/admin/access-scope.server";
import { isUuid } from "@/lib/admin/user-target.server";
import { problemResponse, v1JsonResponse } from "@/lib/http/problem";
import { userEtag } from "@/lib/api-auth/etag";
import { withV1Route } from "@/lib/http/route-handler.server";
import { readVoiceUser } from "@/lib/voice/organization-lookup.server";
import {
  auditPlatformLookup,
  claimsPlatformLookup,
  requirePlatformLookup,
} from "@/lib/voice/platform-lookup.server";

export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ id: string }> };

/**
 * GET /api/v1/users/[id]
 *
 * Reads a single application user (`admin.users.read`). Emits a weak
 * `ETag` derived from `updated_at` so clients can use `If-Match` for
 * optimistic concurrency on subsequent mutations (design §8.1).
 *
 * The platform client (ADR-0003, token spec rule 10) gets only
 * `{ user: { id, primary_email, display_name } }`, and only for an active
 * person with an active membership in an active organization; anyone else is
 * 404. Every answer is audited as `voice.lookup`.
 */
export const GET = withV1Route(async function GET(request: NextRequest, ctx: RouteContext) {
  // ADR-0003: DevResponse Voice's platform client reads people here too, with
  // its own guard and a narrower answer (`user_response` of the token spec).
  if (claimsPlatformLookup(request)) return platformGET(request, ctx);

  const guard = await requireApiPermission(request, "admin.users.read");
  if (!guard.ok) return guard.response;

  const { id } = await ctx.params;
  if (!isUuid(id)) return problemResponse("invalid_request", 400, request);

  const user = await db
    .selectFrom("app_users")
    .select([
      "id",
      "better_auth_user_id",
      "primary_email",
      "display_name",
      "status",
      "status_reason",
      "preferred_locale",
      "created_at",
      "updated_at",
    ])
    .where("id", "=", id)
    .executeTakeFirst();

  // ADR-0001: org admins only see users in their own org; 404 otherwise.
  if (!user || !(await canAccessUser(guard.grant.caller.access, user.id))) {
    return problemResponse("not_found", 404, request);
  }

  return v1JsonResponse({ user }, request, {
    headers: { ETag: userEtag(user.updated_at) },
  });
});

async function platformGET(request: NextRequest, ctx: RouteContext) {
  const { id } = await ctx.params;
  const guard = await requirePlatformLookup(request, "user", id);
  if (!guard.ok) return guard.response;
  const { grant } = guard;

  const user = isUuid(id) ? await readVoiceUser(id) : null;
  await auditPlatformLookup(request, grant, {
    target: "user",
    targetId: id,
    answer: user ? "user" : "not_found",
  });
  if (!user) return problemResponse("not_found", 404, request, { requestId: grant.requestId });
  return v1JsonResponse({ user }, request, {
    requestId: grant.requestId,
    headers: { "Cache-Control": "no-store" },
  });
}
