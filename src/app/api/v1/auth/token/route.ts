import { createHash } from "node:crypto";
import type { NextRequest } from "next/server";
import { auditEvent } from "@/lib/audit.server";
import { decideSecureAccess, getUserAccessContext } from "@/lib/auth-status";
import { getServerEnv } from "@/lib/env";
import {
  consumeToken,
  rateLimitKey,
  rateLimitedProblemResponse,
  type RateLimitResult,
} from "@/lib/http/rate-limit.server";
import { consumeSharedToken } from "@/lib/http/rate-limit-shared.server";
import { consumeSourceThenGlobal } from "@/lib/http/rate-limit-tiered.server";
import { readBoundedText } from "@/lib/bounded-body";
import { clientIpKey } from "@/lib/client-ip";
import { verifyClientCredentials } from "@/lib/api-auth/oauth-clients.server";
import { verifyApiKey } from "@/lib/api-auth/api-keys.server";
import { isBetterAuthUserBanned } from "@/lib/api-auth/ban-status.server";
import {
  mintAccessToken,
  mintVoiceAccessToken,
  type TokenCredentialRef,
} from "@/lib/api-auth/jwt.server";
import { readImpersonatorId } from "@/lib/impersonation";
import { isUuid } from "@/lib/uuid";
import { VOICE_MAX_LIFETIME_SECONDS, isVoiceScopeRequest, voiceScope } from "@/lib/voice/token";
import { ACCESS_TOKEN_TYPE, TOKEN_EXCHANGE_GRANT } from "@/lib/voice/connector";
import type { VoiceOrganizationRef } from "@/lib/voice/connected-app.server";
import { platformScopesIn, solePlatformScope } from "@/lib/provisioning/scope";
import { isPlatformLookupScopeSet } from "@/lib/voice/platform-scope";
import { audienceForResource, resolveRequestedResource } from "@/lib/api-auth/resources";
import { normalizeScopes, scopesAuthorize } from "@/lib/api-auth/scopes";
import { problemResponse, v1JsonResponse } from "@/lib/http/problem";
import { withV1Route } from "@/lib/http/route-handler.server";

export const dynamic = "force-dynamic";

/**
 * POST /api/v1/auth/token
 *
 * OAuth2-style token endpoint (design §6.1). Exchanges a long-lived
 * credential for a short-lived JWT access token, so high-throughput
 * clients verify by signature (JWKS) instead of a per-request DB lookup.
 *
 * Grants:
 *   - `client_credentials` — `client_id` + `client_secret`.
 *   - `api_key`            — `api_key` (a `drk_…` key).
 *   - `session`            — DevResponse Voice only (ADR-0003): the kit
 *     session cookie's value in `session_token`, with `organization_id` and
 *     `resource=<VOICE_PUBLIC_ORIGIN>/v1`. Refused with 400 `invalid_grant`
 *     for an unknown or expired session, an impersonated one, a user who is
 *     not an active member of an active organization, or a banned user.
 *   - token exchange (RFC 8693) — Voice's connectors only (ADR-0003): the
 *     token of an app the person approved (ADR-0004) in `subject_token`, sent
 *     by Voice's platform client. Refused with 400 `invalid_grant`, or 400
 *     `organization_required` listing the organizations to choose from.
 *
 * A request naming Voice's resource gets a Voice token whatever the grant:
 * audience `devresponse-voice`, at most 900 s, `sub` the kit user ID
 * (`app_users.id`), `org` the organization, and a `scope` worked out now from
 * the person's Voice keys in it (`voiceScope`), never copied from the
 * credential.
 *
 * Optional `scope` down-scopes the token to a subset of the credential's
 * scopes. Optional `resource` (RFC 8707, review #50/#53) selects the
 * audience: `<origin>/api/v1` (the default when omitted) or
 * `<origin>/api/mcp`; anything else is `invalid_target`. The endpoint is
 * itself unauthenticated (the credential IS the auth) and rate-limited per
 * trusted client IP, per VERIFIED credential, and deployment-wide. A session
 * cookie this deployment signed has a budget of its own instead of the strict
 * per-IP one: the Voice UI's server asks for everyone who uses it, from one
 * address. Sets `Cache-Control: no-store`.
 */
// The first bucket, taken before the body is read: it bounds how many bodies
// one address can make this route read (at most MAX_BODY_BYTES each), at the
// rate `/api/mcp` gives for the same reason. The stricter buckets below decide
// what may reach a credential check.
const TOKEN_REQUEST_LIMIT = { capacity: 300, refillPerSec: 5 };
// Pre-auth bucket, keyed on the trusted client IP (P2-4). Never keyed on a
// client-supplied value: `client_id` is public and unauthenticated, so a
// client_id-keyed pre-auth bucket let anyone who knew a victim's id drain it
// from any network, let an attacker escape per-IP throttling by rotating
// ids, and turned attacker-chosen strings into limiter keys (review #11).
const TOKEN_IP_LIMIT = { capacity: 10, refillPerSec: 0.5 };
// The session grant's bucket, in place of the two pre-auth ones and only for a
// cookie value whose signature is this deployment's: nobody can make one up, so
// it isn't a client-chosen key (review #11). A satellite's server sends every
// person's request from one address, and in the per-IP bucket ten page loads
// left everyone else without a token.
const TOKEN_SESSION_LIMIT = { capacity: 10, refillPerSec: 0.5 };
// Post-auth bucket, keyed on the credential ONLY AFTER it verified. Gives a
// fair per-credential share behind a shared egress IP without letting an
// unverified request allocate a bucket for an id it does not hold. Stays
// IN-PROCESS: the fan-out is bounded by the credentials the caller holds.
const TOKEN_CREDENTIAL_LIMIT = { capacity: 10, refillPerSec: 0.5 };
// P2-4: a coarse GLOBAL floor independent of any client-supplied value, so
// a distributed credential-stuffing run spoofing XFF still hits a
// deployment-wide ceiling (~5 req/s sustained, 300 burst). It is charged
// only for requests the per-IP bucket admitted (F-18), so one IP cannot hold
// it at zero for every tenant. Both pre-auth buckets consume from the SHARED
// Postgres bucket (review #98): in memory they were per lambda, so
// "deployment-wide" really meant "per invocation".
const TOKEN_GLOBAL_LIMIT = { capacity: 300, refillPerSec: 5 };
// F-78: the largest body read. A token request is a grant type, a credential,
// a scope list and a resource URI; asking for every scope in the catalog is
// about 2 KiB. A larger body is refused with 413 without being buffered.
const MAX_BODY_BYTES = 16 * 1024;
const NO_STORE = { "Cache-Control": "no-store" };

/**
 * Problem+json 429 for a denied limiter check: the v1 surface's one 429
 * (F-130), counted under `api.token` whichever bucket refused, with the
 * bucket's real `Retry-After`. The route calls the bucket primitives directly
 * because its pre-auth floors are keyed on the client IP, not on a grant.
 */
function rateLimitedResponse(
  request: NextRequest,
  result: Extract<RateLimitResult, { ok: false }>,
) {
  return rateLimitedProblemResponse("api.token", result, request, { headers: NO_STORE });
}

/**
 * The request's string fields, or `null` when the body passes
 * {@link MAX_BODY_BYTES} (F-78). A body that cannot be read or parsed reads as
 * empty, which the grant check then refuses, as before.
 */
async function parseBody(request: NextRequest): Promise<Record<string, string> | null> {
  const raw = await readBoundedText(request, MAX_BODY_BYTES);
  if (!raw.ok && raw.reason === "too_large") return null;
  const text = raw.ok ? raw.text : "";
  const contentType = request.headers.get("content-type") ?? "";
  if (contentType.includes("application/json")) {
    let json: unknown = null;
    try {
      json = JSON.parse(text);
    } catch {
      // Malformed JSON: no fields.
    }
    const out: Record<string, string> = {};
    if (typeof json === "object" && json !== null) {
      for (const [k, v] of Object.entries(json)) if (typeof v === "string") out[k] = v;
    }
    return out;
  }
  // Default to form-encoded per the OAuth2 spec.
  const params = new URLSearchParams(text);
  return Object.fromEntries(params.entries());
}

/**
 * The strict pre-auth check. A session grant whose cookie value this deployment
 * signed takes from that session's own bucket, keyed on a digest so the token
 * itself is never stored. Everything else, a session value with a wrong
 * signature included, takes from the per-IP bucket and then the global floor, in
 * that order (F-18): nothing unverified in the body reaches a limiter key
 * (review #11).
 */
async function consumePreAuthToken(
  request: NextRequest,
  body: Record<string, string>,
): Promise<RateLimitResult> {
  if (body.grant_type === "session" && body.session_token) {
    // Loaded here, not at the top: it brings the Better Auth instance, which
    // the credential grants never need.
    const { signedSessionToken } = await import("@/lib/auth-guard");
    const token = await signedSessionToken(body.session_token);
    if (token !== null) {
      const digest = createHash("sha256").update(token).digest("base64url");
      return consumeSharedToken(rateLimitKey("api.token.session", digest), TOKEN_SESSION_LIMIT);
    }
  }
  return consumeSourceThenGlobal("api.token", clientIpKey(request.headers), {
    source: TOKEN_IP_LIMIT,
    global: TOKEN_GLOBAL_LIMIT,
  });
}

export const POST = withV1Route(async function POST(request: NextRequest) {
  const env = getServerEnv();
  if (!env.API_JWT_ENABLED) {
    return problemResponse("unsupported_grant_type", 400, request, {
      detail: "JWT access tokens are not enabled on this deployment.",
      headers: NO_STORE,
    });
  }

  // Two steps, both shared across instances (review #98). First a wide bucket
  // keyed on the trusted proxy hop (P2-4), before the body is read.
  const requestCheck = await consumeSharedToken(
    rateLimitKey("api.token.request", clientIpKey(request.headers)),
    TOKEN_REQUEST_LIMIT,
  );
  if (!requestCheck.ok) return rateLimitedResponse(request, requestCheck);

  const body = await parseBody(request);
  if (!body) {
    return problemResponse("payload_too_large", 413, request, {
      detail: `The request body exceeds ${MAX_BODY_BYTES} bytes.`,
      headers: NO_STORE,
    });
  }

  // Then, before any credential is looked up, the strict ones.
  const preAuthCheck = await consumePreAuthToken(request, body);
  if (!preAuthCheck.ok) return rateLimitedResponse(request, preAuthCheck);

  const grantType = body.grant_type;

  let principalBetterAuthUserId: string;
  let credentialScopes: string[];
  let organizationId: string | null;
  let credentialLabel: string;
  // Source credential → `cid` claim, so the resolver can retire the token the
  // moment the key / client is revoked or rotated (review #43).
  let credential: TokenCredentialRef;
  // A token must never outlive the key it was minted from (review #48).
  // `null` = the credential carries no expiry of its own (clients never do).
  let credentialExpiresAt: Date | null = null;
  // The Better Auth session's id, for the session grant only.
  let sessionId: string | null = null;
  // The approval behind a connected app's token, for the token exchange only.
  let connectedApp: ConnectedAppGrant | null = null;

  if (grantType === "client_credentials") {
    if (!body.client_id || !body.client_secret) {
      return problemResponse("invalid_client", 401, request, { headers: NO_STORE });
    }
    const verified = await verifyClientCredentials(body.client_id, body.client_secret);
    if (!verified) return problemResponse("invalid_client", 401, request, { headers: NO_STORE });
    principalBetterAuthUserId = verified.betterAuthUserId;
    credentialScopes = verified.scopes;
    organizationId = verified.organizationId;
    credentialLabel = body.client_id;
    credential = { kind: "oauth_client", id: verified.clientRowId };
  } else if (grantType === "api_key") {
    if (!env.API_KEYS_ENABLED) {
      return problemResponse("unsupported_grant_type", 400, request, {
        detail: "API key grants are not enabled on this deployment.",
        headers: NO_STORE,
      });
    }
    if (!body.api_key) {
      return problemResponse("invalid_client", 401, request, { headers: NO_STORE });
    }
    const verified = await verifyApiKey(body.api_key);
    if (!verified) return problemResponse("invalid_client", 401, request, { headers: NO_STORE });
    principalBetterAuthUserId = verified.betterAuthUserId;
    credentialScopes = verified.scopes;
    organizationId = verified.organizationId;
    credentialLabel = verified.id;
    credential = { kind: "api_key", id: verified.id };
    credentialExpiresAt = verified.expiresAt;
  } else if (grantType === "session") {
    // ADR-0003 (token spec rule 8). Every refusal is the same 400
    // `invalid_grant`, so the answer does not tell a guessed value from an
    // expired one, a member from a stranger, or an impersonation.
    const invalidGrant = (detail: string) =>
      problemResponse("invalid_grant", 400, request, { detail, headers: NO_STORE });
    const sessionToken = body.session_token ?? "";
    const requestedOrg = body.organization_id ?? "";
    if (sessionToken === "" || sessionToken.length > 4096 || !isUuid(requestedOrg)) {
      return invalidGrant("The session or organization is not valid for a token.");
    }
    // Loaded here, not at the top: it brings the Better Auth instance, which
    // the credential grants never need.
    const { getSessionByCookieValue } = await import("@/lib/auth-guard");
    const session = await getSessionByCookieValue(sessionToken, request.headers);
    if (!session) return invalidGrant("The session or organization is not valid for a token.");
    const impersonatorId = readImpersonatorId(session);
    if (impersonatorId) {
      // Staff who help a customer use Voice's audited DR-Act-As instead. The
      // row names the human behind the session (F-07).
      await auditEvent({
        eventType: "token.denied",
        outcome: "denied",
        actorBetterAuthUserId: impersonatorId,
        organizationId: requestedOrg,
        reason: "impersonated_session",
        request,
        metadata: { grantType, impersonatedBetterAuthUserId: session.user.id },
      });
      return invalidGrant("The session or organization is not valid for a token.");
    }
    principalBetterAuthUserId = session.user.id;
    credentialScopes = [];
    organizationId = requestedOrg;
    credentialLabel = `session:${session.session.id}`;
    // Never used for a session: it mints only Voice tokens, whose `cid` is
    // `session:<id>` (below).
    credential = { kind: "api_key", id: "" };
    sessionId = session.session.id;
  } else if (grantType === TOKEN_EXCHANGE_GRANT) {
    const grant = await connectedAppGrant(request, body, env.VOICE_OPERATOR_ORG_ID ?? null);
    if (grant instanceof Response) return grant;
    connectedApp = grant;
    principalBetterAuthUserId = grant.betterAuthUserId;
    credentialScopes = [];
    organizationId = grant.organization.id;
    credentialLabel = grant.cid;
    // Never used, as for a session: only Voice tokens are minted from it.
    credential = { kind: "api_key", id: "" };
  } else {
    return problemResponse("unsupported_grant_type", 400, request, { headers: NO_STORE });
  }
  // The two grants that carry a person's own authority, for Voice only.
  const personal = sessionId !== null || connectedApp !== null;

  // Per-credential bucket, allocated only now that the credential verified:
  // a wrong-secret request never touches it, so a remote party holding only
  // a victim's public client_id cannot drain the victim's budget, and
  // unknown ids never create limiter entries (review #11).
  const credentialCheck = consumeToken(
    rateLimitKey("api.token.credential", credentialLabel),
    TOKEN_CREDENTIAL_LIMIT,
  );
  if (!credentialCheck.ok) return rateLimitedResponse(request, credentialCheck);

  // The principal must still be an active member OF THE CREDENTIAL'S BOUND
  // ORG — evaluate the issuance gate against that org, not the active_org
  // cookie / earliest membership, so a token is never minted for a tenant the
  // principal is no longer active in (MACHINE-1, consistent with the use-time
  // resolution in resolveCaller).
  const access = await getUserAccessContext(principalBetterAuthUserId, { organizationId });
  if (decideSecureAccess(access.status, access.membershipStatus) !== "allow") {
    if (personal) {
      return problemResponse("invalid_grant", 400, request, {
        detail: "The session, approval or organization is not valid for a token.",
        headers: NO_STORE,
      });
    }
    return problemResponse("invalid_client", 401, request, {
      detail: "The credential's principal is not an active member.",
      headers: NO_STORE,
    });
  }

  // MAPI-2: decideSecureAccess is status/membership-based and never reads the
  // Better Auth `banned` flag, so a banned principal would still mint a token
  // here — dead-on-arrival at resolveCaller, but it should never be issued.
  // Reject + audit at mint time. Applies to both grant types (each resolved a
  // betterAuthUserId above). 401 invalid_client matches the other failed-
  // credential responses on this endpoint.
  if (await isBetterAuthUserBanned(principalBetterAuthUserId)) {
    await auditEvent({
      eventType: "token.denied",
      outcome: "denied",
      actorBetterAuthUserId: principalBetterAuthUserId,
      appUserId: access.appUserId,
      organizationId,
      reason: "principal_banned",
      request,
      metadata: { grantType, credential: credentialLabel },
    });
    if (personal) {
      return problemResponse("invalid_grant", 400, request, {
        detail: "The session, approval or organization is not valid for a token.",
        headers: NO_STORE,
      });
    }
    return problemResponse("invalid_client", 401, request, {
      detail: "The credential's principal is banned.",
      headers: NO_STORE,
    });
  }

  // RFC 8707 resource indicator → audience (review #50/#53). The allow-list
  // is derived from the deployment's own origin and, for Voice, from
  // VOICE_PUBLIC_ORIGIN, never from the request, and an unknown resource is
  // refused with the RFC's `invalid_target` rather than silently minted for
  // the default. Omitted → the v1 API audience, exactly what every
  // pre-existing client already receives. The session grant and the
  // token exchange mint for Voice only.
  const resource = resolveRequestedResource(
    body.resource,
    env.BETTER_AUTH_URL,
    env.VOICE_PUBLIC_ORIGIN,
  );
  if (!resource || (personal && resource.kind !== "voice")) {
    return problemResponse("invalid_target", 400, request, {
      detail: "The requested resource is not one this authorization server issues tokens for.",
      headers: NO_STORE,
    });
  }
  const requested = normalizeScopes(body.scope);

  // ADR-0003 (token spec rule 12): the platform client mints one thing, a kit
  // v1 token carrying exactly `platform.voice.lookup`, which opens the two
  // Voice lookups and nothing else. No Voice token, no MCP token; and a
  // credential carrying the scope beside others, or bound to an organization,
  // is not the platform client and mints nothing. ADR-0005: the provisioning
  // client likewise, with its own scope and its own one route.
  if (platformScopesIn(credentialScopes).length > 0) {
    if (
      credential.kind !== "oauth_client" ||
      solePlatformScope(credentialScopes) === null ||
      organizationId !== null
    ) {
      return problemResponse("invalid_client", 401, request, { headers: NO_STORE });
    }
    if (resource.kind !== "v1") {
      return problemResponse("invalid_target", 400, request, {
        detail: "The platform client's tokens are for the kit's own API only.",
        headers: NO_STORE,
      });
    }
  }

  if (resource.kind === "voice") {
    return mintVoiceToken({
      request,
      grantType,
      principalBetterAuthUserId,
      appUserId: access.appUserId,
      permissions: access.permissions,
      organizationId,
      credentialScopes: personal ? null : credentialScopes,
      credentialExpiresAt,
      cid:
        connectedApp?.cid ??
        (sessionId !== null ? `session:${sessionId}` : `${credential.kind}:${credential.id}`),
      credentialLabel,
      requested,
      resource: resource.resource,
      ttlSeconds: env.API_JWT_ACCESS_TTL_SECONDS,
      // The organization connector never carries an operator key.
      operatorOrgId:
        connectedApp?.connector === "organization" ? null : (env.VOICE_OPERATOR_ORG_ID ?? null),
      extra: connectedApp
        ? { organization: connectedApp.organization, organizations: connectedApp.organizations }
        : {},
    });
  }

  // Optional down-scoping: requested scopes must be a subset of the
  // credential's scopes (never a superset).
  let effectiveScopes = credentialScopes;
  if (requested.length > 0) {
    const exceeded = requested.filter((s) => !scopesAuthorize(credentialScopes, s));
    if (exceeded.length > 0) {
      return problemResponse("invalid_scope", 400, request, {
        extra: { exceededScopes: exceeded },
        headers: NO_STORE,
      });
    }
    effectiveScopes = requested;
  }

  const audience = audienceForResource(resource.kind, env);

  // Cap the token's lifetime at the key's own expiry (review #48): a JWT that
  // outlives its source key would let a "this key expires at midnight" policy
  // leak by up to a full TTL. `verifyApiKey` already refused a key past its
  // `expires_at`; the remaining edge is a key expiring within the next second,
  // whose floor()'d remaining life is 0 — never mint a 0/negative TTL, refuse
  // it the same way an expired key is refused.
  let ttlSeconds = env.API_JWT_ACCESS_TTL_SECONDS;
  if (credentialExpiresAt) {
    const remaining = Math.floor((credentialExpiresAt.getTime() - Date.now()) / 1000);
    if (remaining < 1) {
      return problemResponse("invalid_client", 401, request, {
        detail: "The API key has expired.",
        headers: NO_STORE,
      });
    }
    ttlSeconds = Math.min(ttlSeconds, remaining);
  }

  const jti = crypto.randomUUID();
  let minted: Awaited<ReturnType<typeof mintAccessToken>>;
  try {
    minted = await mintAccessToken({
      subject: principalBetterAuthUserId,
      scopes: effectiveScopes,
      organizationId,
      jti,
      ttlSeconds,
      audience,
      credential,
    });
  } catch (error) {
    // Minting fails only on the server's own signing key (F-22, review #50):
    // a logged problem+json 500 with the cause, not an unhandled throw — the
    // client did nothing wrong and must not be told its credentials are bad.
    return problemResponse("internal_error", 500, request, {
      cause: error,
      detail: "The token could not be signed.",
      headers: NO_STORE,
    });
  }

  await auditEvent({
    eventType: "token.issued",
    outcome: "success",
    actorBetterAuthUserId: principalBetterAuthUserId,
    appUserId: access.appUserId,
    organizationId,
    request,
    metadata: {
      grantType,
      credential: credentialLabel,
      jti,
      scopes: effectiveScopes,
      resource: resource.resource,
      audience,
      expiresIn: minted.expiresInSeconds,
    },
  });

  return v1JsonResponse(
    {
      access_token: minted.token,
      token_type: "Bearer",
      expires_in: minted.expiresInSeconds,
      scope: minted.scopes.join(" "),
    },
    request,
    { headers: NO_STORE },
  );
});

interface ConnectedAppGrant {
  betterAuthUserId: string;
  connector: "organization" | "operator";
  /** `connected_app:<approval id>`. */
  cid: string;
  organization: VoiceOrganizationRef;
  organizations: VoiceOrganizationRef[];
}

/**
 * The token exchange (ADR-0003 "The connected-app exchange"): checks that the
 * caller is Voice's platform client, that the app's token is for one of
 * Voice's connectors and its approval still stands, and settles the
 * organization. Everything the other grants check of the person follows in
 * the route. The answer to a refusal, or the grant.
 */
async function connectedAppGrant(
  request: NextRequest,
  body: Record<string, string>,
  operatorOrgId: string | null,
): Promise<ConnectedAppGrant | Response> {
  const client =
    body.client_id && body.client_secret
      ? await verifyClientCredentials(body.client_id, body.client_secret)
      : null;
  if (!client || client.organizationId !== null || !isPlatformLookupScopeSet(client.scopes)) {
    return problemResponse("invalid_client", 401, request, { headers: NO_STORE });
  }
  const refused = () =>
    problemResponse("invalid_grant", 400, request, {
      detail: "The app's token or the organization is not valid for a Voice token.",
      headers: NO_STORE,
    });
  const requestedOrg = body.organization_id ?? "";
  if (!body.subject_token || body.subject_token_type !== ACCESS_TOKEN_TYPE) return refused();
  if (requestedOrg !== "" && !isUuid(requestedOrg)) return refused();
  // Loaded here, as for the session grant: it brings the Better Auth instance.
  const { verifyConnectedAppToken, voiceOrganizationsOf } =
    await import("@/lib/voice/connected-app.server");
  const subject = await verifyConnectedAppToken(body.subject_token);
  if (!subject) return refused();

  const organizations = await voiceOrganizationsOf(
    subject.betterAuthUserId,
    subject.connector,
    operatorOrgId,
  );
  const organization =
    requestedOrg !== "" && subject.connector === "organization"
      ? organizations.find((each) => each.id === requestedOrg)
      : organizations.length === 1
        ? organizations[0]
        : undefined;
  if (!organization) {
    if (requestedOrg !== "" || subject.connector === "operator") return refused();
    return problemResponse("organization_required", 400, request, {
      detail:
        organizations.length === 0
          ? "This person can use Voice in no organization."
          : "This person can use Voice in several organizations: name one in organization_id.",
      extra: { organizations },
      headers: NO_STORE,
    });
  }
  return {
    betterAuthUserId: subject.betterAuthUserId,
    connector: subject.connector,
    cid: `connected_app:${subject.approvalId}`,
    organization,
    organizations,
  };
}

/**
 * Mints a DevResponse Voice token (ADR-0003; token spec rules 1 to 11, 15).
 * The caller has verified the credential or session and that the person is an
 * active, unbanned member of `organizationId` (rule 1).
 */
async function mintVoiceToken(input: {
  request: NextRequest;
  grantType: string;
  principalBetterAuthUserId: string;
  appUserId: string | null;
  permissions: ReadonlyArray<string>;
  organizationId: string | null;
  /** `null` for the session grant, which carries the person's own authority. */
  credentialScopes: ReadonlyArray<string> | null;
  credentialExpiresAt: Date | null;
  cid: string;
  credentialLabel: string;
  requested: string[];
  resource: string;
  ttlSeconds: number;
  operatorOrgId: string | null;
  /** Members the answer carries beside the token's own. */
  extra: Record<string, unknown>;
}) {
  const { request } = input;
  // A Voice token always names one organization (spec `token_claims.org`).
  if (!input.organizationId || !input.appUserId) {
    return problemResponse("invalid_request", 400, request, {
      detail: "A Voice token needs a credential bound to one organization.",
      headers: NO_STORE,
    });
  }
  // The request's scope only narrows, and names Voice keys only (rule 4).
  const invalid = input.requested.filter((scope) => !isVoiceScopeRequest(scope));
  if (invalid.length > 0) {
    return problemResponse("invalid_scope", 400, request, {
      extra: { invalidScopes: invalid.slice(0, 20) },
      headers: NO_STORE,
    });
  }
  // Rules 5 and 6: what the person holds now, narrowed by the credential and
  // the request; the operator keys only in the operator's organization.
  const scopes = voiceScope({
    heldPermissions: input.permissions,
    credentialScopes: input.credentialScopes,
    requestedScopes: input.requested,
    organizationId: input.organizationId,
    operatorOrgId: input.operatorOrgId,
  });
  // Rule 3: never past 900 s, nor past an API key's own expiry.
  let ttlSeconds = Math.min(input.ttlSeconds, VOICE_MAX_LIFETIME_SECONDS);
  if (input.credentialExpiresAt) {
    const remaining = Math.floor((input.credentialExpiresAt.getTime() - Date.now()) / 1000);
    if (remaining < 1) {
      return problemResponse("invalid_client", 401, request, {
        detail: "The API key has expired.",
        headers: NO_STORE,
      });
    }
    ttlSeconds = Math.min(ttlSeconds, remaining);
  }

  const jti = crypto.randomUUID();
  let minted: Awaited<ReturnType<typeof mintVoiceAccessToken>>;
  try {
    minted = await mintVoiceAccessToken({
      // Rule 13: the ID GET /api/v1/users/{id} accepts.
      subject: input.appUserId,
      organizationId: input.organizationId,
      scopes,
      jti,
      ttlSeconds,
      cid: input.cid,
    });
  } catch (error) {
    return problemResponse("internal_error", 500, request, {
      cause: error,
      detail: "The token could not be signed.",
      headers: NO_STORE,
    });
  }

  await auditEvent({
    eventType: "token.issued",
    outcome: "success",
    actorBetterAuthUserId: input.principalBetterAuthUserId,
    appUserId: input.appUserId,
    organizationId: input.organizationId,
    request,
    metadata: {
      grantType: input.grantType,
      credential: input.credentialLabel,
      jti,
      scopes,
      resource: input.resource,
      audience: minted.audience,
      expiresIn: minted.expiresInSeconds,
    },
  });

  return v1JsonResponse(
    {
      access_token: minted.token,
      token_type: "Bearer",
      expires_in: minted.expiresInSeconds,
      scope: scopes.join(" "),
      ...input.extra,
    },
    request,
    { headers: NO_STORE },
  );
}
