import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { requireAccountUser } from "@/lib/account/guard.server";
import { auditEvent } from "@/lib/audit.server";
import { getServerEnv } from "@/lib/env";
import { adminErrorResponse } from "@/lib/http/errors.server";
import { DEFAULT_ADMIN_MUTATION_LIMIT, enforceRateLimit } from "@/lib/http/rate-limit.server";
import { getOrCreateRequestId } from "@/lib/http/request-id.server";
import { withAdminRoute } from "@/lib/http/route-handler.server";
import { disconnectApp } from "@/lib/oauth-provider/connected-apps.server";

export const dynamic = "force-dynamic";

/**
 * DELETE /api/account/connected-apps/[id] (ADR-0004)
 *
 * Disconnects one app from the CALLER'S OWN account: the approval and every
 * refresh token behind it. An id that is not theirs answers the same 404 as
 * one that does not exist. A cookie session only, and never an impersonated
 * one (the guard's IMP-1 default).
 */
export const DELETE = withAdminRoute(async function DELETE(
  request: NextRequest,
  ctx: { params: Promise<{ id: string }> },
) {
  if (!getServerEnv().OAUTH_PROVIDER_ENABLED) {
    return adminErrorResponse("not_found", 404, request);
  }
  const guard = await requireAccountUser(request, "account.apikeys.manage");
  if (!guard.ok) return guard.response;
  const { actor } = guard;
  const requestId = getOrCreateRequestId(request);
  if (actor.callerKind !== "session") {
    return adminErrorResponse("forbidden", 403, request, { requestId });
  }
  const limited = enforceRateLimit(
    "account.connected_apps",
    actor.betterAuthUserId,
    DEFAULT_ADMIN_MUTATION_LIMIT,
    request,
    requestId,
  );
  if (limited) return limited;

  const { id } = await ctx.params;
  const disconnected = await disconnectApp(actor.betterAuthUserId, id);
  if (!disconnected) return adminErrorResponse("not_found", 404, request, { requestId });

  await auditEvent({
    eventType: "connected_app.revoked",
    outcome: "success",
    actorBetterAuthUserId: actor.betterAuthUserId,
    appUserId: actor.appUserId,
    request,
    requestId,
    metadata: { clientId: disconnected.clientId, reason: "self_revoked" },
  });
  return NextResponse.json({ ok: true });
});
