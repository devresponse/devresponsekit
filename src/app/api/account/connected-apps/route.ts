import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { APIError } from "better-auth/api";
import { z } from "zod";
import { requireAccountUser } from "@/lib/account/guard.server";
import { auditEvent } from "@/lib/audit.server";
import { auth } from "@/lib/auth";
import { withTrustedClientIp } from "@/lib/client-ip";
import { getServerEnv } from "@/lib/env";
import { adminErrorResponse } from "@/lib/http/errors.server";
import { DEFAULT_ADMIN_MUTATION_LIMIT, enforceRateLimit } from "@/lib/http/rate-limit.server";
import { getOrCreateRequestId } from "@/lib/http/request-id.server";
import { withAdminRoute } from "@/lib/http/route-handler.server";

export const dynamic = "force-dynamic";

const decisionSchema = z.strictObject({
  accept: z.boolean(),
  /** The approval page's query string, signed by the provider. */
  query: z.string().min(1).max(8000),
});

/**
 * POST /api/account/connected-apps (ADR-0004)
 *
 * Records the CALLER'S decision about an app that asked for access, and
 * answers `{ url }`: where the browser goes next, with a one-time code or with
 * the refusal. The provider verifies the signature on `query` (it lives ten
 * minutes), so the app, the scopes and the return address are the ones the
 * approval page was opened with.
 *
 * A COOKIE SESSION ONLY: an API key that could approve apps could mint itself
 * a longer-lived way in. An impersonated session is refused by the guard's
 * IMP-1 default, for the same reason. The provider's own `/oauth2/consent` is
 * closed over HTTP (`AUTH_DISABLED_PATHS`), so this is the only way in, with
 * the account guard, a rate limit and an audit row.
 */
export const POST = withAdminRoute(async function POST(request: NextRequest) {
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

  const parsed = decisionSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return adminErrorResponse("invalid_body", 400, request, { requestId });
  const { accept, query } = parsed.data;

  let url: string;
  try {
    const answer = await auth.api.oauth2Consent({
      body: { accept, oauth_query: query },
      // A copy: the plugin sets `accept` on it. Never `request` (F-06).
      headers: withTrustedClientIp(request.headers),
    });
    url = answer.url;
  } catch (err) {
    if (err instanceof APIError && err.statusCode < 500) {
      return adminErrorResponse("approval_expired", 400, request, { requestId });
    }
    throw err;
  }

  const asked = new URLSearchParams(query);
  const metadata = {
    clientId: asked.get("client_id"),
    resources: asked.getAll("resource"),
    scopes: (asked.get("scope") ?? "").split(" ").filter(Boolean),
  };
  const context = {
    actorBetterAuthUserId: actor.betterAuthUserId,
    appUserId: actor.appUserId,
    request,
    requestId,
    metadata,
  };
  if (!accept) {
    await auditEvent({ eventType: "connected_app.declined", outcome: "denied", ...context });
  } else if (URL.canParse(url) && new URL(url).searchParams.has("code")) {
    await auditEvent({ eventType: "connected_app.approved", outcome: "success", ...context });
  }
  return NextResponse.json({ url }, { headers: { "cache-control": "no-store" } });
});
