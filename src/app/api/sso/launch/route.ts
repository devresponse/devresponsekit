import { NextResponse, type NextRequest } from "next/server";
import { auditEvent } from "@/lib/audit.server";
import { getCurrentSession, getImpersonatorId } from "@/lib/auth-guard";
import { noteSessionImpersonation } from "@/lib/impersonation-attribution.server";
import { createSsoHandoffRedirect } from "@/lib/sso.server";
import { isSsoHandoffSelfIssuer, isSsoHandoffSignerConfigured } from "@/lib/jwt-handoff.server";
import { APP_ID_RE } from "@/lib/admin/enterprise-apps";
import { findReturnApplication } from "@/lib/app-return.server";
import { adminErrorResponse } from "@/lib/http/errors.server";
import { getOrCreateRequestId } from "@/lib/http/request-id.server";
import { buildSsoLaunchReturnPath, parseAppReturnPath } from "@/lib/sso-launch-return";
import { DEFAULT_SSO_LAUNCH_LIMIT, enforceRateLimit } from "@/lib/http/rate-limit.server";
import { enforceSharedRateLimit } from "@/lib/http/rate-limit-shared.server";
import { clientIpKey } from "@/lib/client-ip";
import { defaultLocale, isSupportedLocale } from "@/config/i18n-config";
import { logServerError } from "@/lib/observability/logger.server";
import { logPreAuthRefusal } from "@/lib/observability/pre-auth-refusal.server";
import { captureServerError } from "@/lib/observability/server";
import { withAdminRoute } from "@/lib/http/route-handler.server";
import { wantsPage } from "@/lib/http/wants-page";

export const dynamic = "force-dynamic";

/**
 * GET /api/sso/launch
 *
 * Generates a one-time, short-lived JWT handoff redirect for cross-
 * subdomain SSO. The token is never returned in JSON; a failed launch by a
 * signed-in user is always audit-logged, a signed-out one is logged to
 * stdout + counted instead (F-15). The success response sets
 * `Referrer-Policy: no-referrer` so the target subdomain cannot leak
 * the launching URL to third parties.
 *
 * Order of checks (review #4, #16):
 *   1. `applicationId` shape (`APP_ID_RE`) — a missing/malformed id is a
 *      plain 400 with NO database work and NO audit row: this is a public,
 *      SameSite=Lax-reachable GET, and an unauthenticated flood must not be
 *      able to write attacker-chosen strings into the append-only audit
 *      table.
 *   2. Per-principal rate limit — bounds the audit/nonce/purge writes below.
 *      Signed in, it is keyed on the session user id in the per-process
 *      bucket. Signed out, it is keyed on the trusted client IP and taken
 *      from the SHARED bucket (F-19), because there the caller chooses the
 *      fan-out. The signed-out redirect writes no audit row at all (F-15).
 *   3. Session, then impersonation: an impersonated session is REFUSED. The
 *      satellite session the consumer would mint carries no `impersonatedBy`,
 *      outlives the impersonation cap, and is attributed to the target — it
 *      would launder the admin's impersonation into an unmarked session
 *      (and, on a shared-DB satellite, escape the tenant confinement that
 *      makes the impersonation escalation guard sound — see
 *      `/api/preferences/active-org`, P0-1).
 *   4. Signing key (review #5): `SSO_HANDOFF_PRIVATE_KEY` is OPTIONAL at boot
 *      (a consumer-only satellite never issues), so a deployment that tries
 *      to LAUNCH without one fails closed here — `503 sso_not_configured`,
 *      audited + logged — before any nonce/purge write. So does one that holds
 *      a key but is not the issuer `SSO_HANDOFF_ISSUER` names (F-80, reason
 *      `not_the_issuer`): what it signed would carry the issuer's `iss`. Such a
 *      deployment normally fails to boot; `signSsoHandoff` refuses it too.
 *
 * Signed-out continuation: the redirect to sign-in carries a `returnTo` so the
 * launch survives authentication. Without it a user arriving from a satellite's
 * application switcher — which links here because a consumer holds no signing
 * key — signed in and landed on this deployment's dashboard rather than the
 * application they clicked; satellite sessions are independent of this one, so
 * that is the ordinary case, not an edge case. The target is a localized PAGE
 * (`/{locale}/sso/launch`), never this API path: `getSafeReturnTo` refuses
 * `/api/` returnTo values on purpose, and that rule stays intact. See
 * `@/lib/sso-launch-return`.
 *
 * `returnTo` (optional) is the page of the APPLICATION to end on, a path only;
 * the host is always the registered origin. It survives the sign-in or sign-up
 * above and reaches the application as the token's `returnTo` claim.
 *
 * The signed-out redirect also scopes sign-in to the application's organization
 * (`org`). A person who creates an account there would otherwise be placed in
 * the default organization, and the launch would then refuse them.
 *
 * Every refusal answers the shared `{ error, message, requestId }` envelope
 * (`adminErrorResponse`, F-129); they were a bare `{ error }` with no id in
 * the body, so a refused launch could not be tied to its audit row from the
 * response alone.
 */
export const GET = withAdminRoute(async function GET(request: NextRequest) {
  const applicationId = request.nextUrl.searchParams.get("applicationId");
  const localeParam = request.nextUrl.searchParams.get("locale");
  const locale = localeParam && isSupportedLocale(localeParam) ? localeParam : defaultLocale;

  if (!applicationId) {
    return adminErrorResponse("missing_application_id", 400, request);
  }
  if (!APP_ID_RE.test(applicationId)) {
    return adminErrorResponse("invalid_application_id", 400, request);
  }

  const appReturnTo = parseAppReturnPath(request.nextUrl.searchParams.get("returnTo"));

  const session = await getCurrentSession();
  // F-07: read directly, not through a guard, so record an impersonation here;
  // the per-principal bucket below then charges the human behind the session.
  noteSessionImpersonation(request, session);

  // F-19: the two branches are different limits, so they are two calls. A
  // signed-in caller is a principal that holds a session, and its fan-out is
  // bounded by the sessions it holds, so its bucket can live in this process.
  // A signed-out caller is only an IP, and one bucket per process multiplied
  // its budget by the number of warm instances a flood reached, so its bucket
  // is shared. Its own scope keeps it, and the denial counter, apart from
  // signed-in traffic. There is no deployment-wide floor behind it: that would
  // turn away real users on their way to sign-in, and a signed-out launch costs
  // only a redirect and a log line (F-15).
  const limited = session
    ? enforceRateLimit("sso.launch", session.user.id, DEFAULT_SSO_LAUNCH_LIMIT, request)
    : await enforceSharedRateLimit(
        "sso.launch.signed_out",
        clientIpKey(request.headers),
        DEFAULT_SSO_LAUNCH_LIMIT,
        request,
      );
  if (limited) return limited;

  if (!session) {
    // F-15: no session means no one to attribute a row to, and an anonymous
    // loop (≈86k requests a day per IP under the limiter) must not grow the
    // append-only audit table — this is also the ordinary signed-out
    // continuation. Logged + counted instead; the refusals below have a
    // session and stay audited.
    logPreAuthRefusal({
      eventType: "sso.launch.failure",
      outcome: "failure",
      reason: "unauthenticated",
      request,
      metadata: { targetApplicationId: applicationId },
    });
    const signInUrl = new URL(`/${locale}/sign-in`, request.url);
    // Non-null in practice — `applicationId` passed APP_ID_RE above and
    // `locale` is already narrowed — but the builder owns that judgement, so a
    // null result simply omits the parameter and preserves the old behaviour.
    const returnTo = buildSsoLaunchReturnPath(applicationId, locale, appReturnTo);
    if (returnTo) signInUrl.searchParams.set("returnTo", returnTo);
    // Best effort: without the scope an existing member can still sign in, so a
    // failed lookup must not break the redirect.
    try {
      const app = await findReturnApplication({ id: applicationId });
      if (app?.organizationSlug) signInUrl.searchParams.set("org", app.organizationSlug);
    } catch (err) {
      logServerError("sso.launch.organization_lookup_failed", {
        requestId: getOrCreateRequestId(request),
        err,
      });
    }
    return NextResponse.redirect(signInUrl);
  }

  const impersonatorId = getImpersonatorId(session);
  if (impersonatorId) {
    // Attribute the denial to the human behind the session (the admin), not
    // the impersonated target, so the audit row names who actually tried.
    await auditEvent({
      eventType: "sso.launch.failure",
      outcome: "denied",
      reason: "forbidden_while_impersonating",
      actorBetterAuthUserId: impersonatorId,
      targetApplicationId: applicationId,
      request,
      metadata: { impersonatedBetterAuthUserId: session.user.id },
    });
    return adminErrorResponse("forbidden_while_impersonating", 403, request);
  }

  const configError = !isSsoHandoffSignerConfigured()
    ? "signing_key_not_configured"
    : !isSsoHandoffSelfIssuer()
      ? "not_the_issuer"
      : null;
  if (configError) {
    const err = new Error(
      configError === "not_the_issuer"
        ? "SSO_HANDOFF_PRIVATE_KEY is set, but this deployment is not SSO_HANDOFF_ISSUER"
        : "SSO_HANDOFF_PRIVATE_KEY is not configured",
    );
    // The id `withAdminRoute` memoised and stamps on this 503, so the log line,
    // the Sentry event and the audit row below join to the response.
    const requestId = getOrCreateRequestId(request);
    logServerError("sso.launch.config_error", {
      requestId,
      reason: configError,
      err,
    });
    captureServerError(err, { requestId, status: 503 });
    await auditEvent({
      eventType: "sso.launch.failure",
      outcome: "error",
      reason: configError,
      actorBetterAuthUserId: session.user.id,
      targetApplicationId: applicationId,
      request,
    });
    // F-129: the envelope logs its own `admin.sso_not_configured` line for a
    // 5xx (OPS-OBS-2). The line above stays because it carries the reason, and
    // the Sentry event is captured there, so no `cause` is passed here.
    return adminErrorResponse("sso_not_configured", 503, request, { requestId });
  }

  try {
    const redirectUrl = await createSsoHandoffRedirect({
      applicationId,
      betterAuthUserId: session.user.id,
      returnTo: appReturnTo,
    });

    await auditEvent({
      eventType: "sso.launch.success",
      outcome: "success",
      actorBetterAuthUserId: session.user.id,
      targetApplicationId: applicationId,
      request,
    });

    const response = NextResponse.redirect(redirectUrl);
    response.headers.set("Referrer-Policy", "no-referrer");
    response.headers.set("Cache-Control", "no-store");
    return response;
  } catch (error) {
    await auditEvent({
      eventType: "sso.launch.failure",
      outcome: "failure",
      actorBetterAuthUserId: session.user.id,
      targetApplicationId: applicationId,
      reason: error instanceof Error ? error.message : "unknown_error",
      request,
    });
    // A new account often arrives here straight from its first sign-in. When it
    // still waits for approval, or is blocked, a browser gets the page that says
    // so, as the application shell would show it, not a JSON error.
    if (wantsPage(request) && error instanceof Error) {
      const page =
        error.message === "sso_denied:pending_approval"
          ? "pending-approval"
          : error.message === "sso_denied:blocked"
            ? "blocked"
            : null;
      if (page) return NextResponse.redirect(new URL(`/${locale}/${page}`, request.url));
    }
    return adminErrorResponse("sso_launch_failed", 403, request);
  }
});
