import "server-only";
import { decodeJwt } from "jose";
import type { NextRequest, NextResponse } from "next/server";
import { db } from "@/db/database";
import { auditEvent } from "@/lib/audit.server";
import { looksLikeApiKey } from "@/lib/api-auth/api-key";
import { resolveCallerDetailed, type ResolvedCaller } from "@/lib/api-auth/resolve-caller.server";
import { decideSecureAccess } from "@/lib/auth-status";
import { getOrCreateRequestId } from "@/lib/http/request-id.server";
import { problemResponse } from "@/lib/http/problem";
import { solePlatformScope, type PlatformScope } from "@/lib/provisioning/scope";
import { logPreAuthRefusal } from "@/lib/observability/pre-auth-refusal.server";
import {
  PLATFORM_VOICE_LOOKUP_SCOPE,
  carriesPlatformLookupScope,
} from "@/lib/voice/platform-scope";

/**
 * The guard of DevResponse Voice's two lookups, `GET /api/v1/organizations/{id}`
 * and the platform path of `GET /api/v1/users/{id}` (ADR-0003; token spec
 * rule 12).
 *
 * The caller must be a kit access token minted from THE platform OAuth client:
 * an active client with no organization whose stored scopes are exactly
 * `platform.voice.lookup`, the token's own scope being the same, minted for
 * the kit's v1 audience. Nothing else passes: not a cookie, not an API key,
 * not a `*` credential, not a super admin. Every use is audited as
 * `voice.lookup`, granted or refused, once the caller is known.
 */

export type PlatformLookupTarget = "organization" | "user";

export interface PlatformLookupGrant {
  caller: ResolvedCaller;
  requestId: string;
  clientRowId: string;
}

export type PlatformLookupResult =
  { ok: true; grant: PlatformLookupGrant } | { ok: false; response: NextResponse };

const AUDIT_EVENT = "voice.lookup";

/**
 * True when the request's bearer token SAYS it carries the platform scope.
 * Read without verifying, only to choose between the platform path and the
 * ordinary admin path of a route both share; the chosen guard then verifies
 * the token in full. A forged claim gains nothing: it only sends the request
 * to the stricter guard.
 */
export function claimsPlatformLookup(request: { headers: Headers }): boolean {
  const token = /^Bearer\s+(\S+)\s*$/i.exec(request.headers.get("authorization") ?? "")?.[1];
  if (!token || looksLikeApiKey(token)) return false;
  try {
    const scope = decodeJwt(token).scope;
    return typeof scope === "string" && carriesPlatformLookupScope(scope.split(/\s+/));
  } catch {
    return false;
  }
}

export async function requirePlatformLookup(
  request: NextRequest,
  target: PlatformLookupTarget,
  targetId: string,
): Promise<PlatformLookupResult> {
  const requestId = getOrCreateRequestId(request);
  const resolution = await resolveCallerDetailed(request, { allowPlatformLookup: true });
  if (!resolution.ok) {
    // Before the caller is known: logged and counted, never audited (F-15).
    logPreAuthRefusal({
      eventType: "voice.lookup.denied",
      outcome: "denied",
      reason: resolution.reason,
      request,
      requestId,
      metadata: { target },
    });
    const realm = 'Bearer realm="devresponse-api"';
    return {
      ok: false,
      response: problemResponse("unauthorized", 401, request, {
        requestId,
        headers: {
          "WWW-Authenticate":
            resolution.reason === "no_credential" ? realm : `${realm}, error="invalid_token"`,
        },
      }),
    };
  }
  const caller = resolution.caller;
  const credential = caller.jwt?.credential ?? null;

  const problem = await platformCallerProblem(caller, PLATFORM_VOICE_LOOKUP_SCOPE);
  if (problem) {
    await auditEvent({
      eventType: AUDIT_EVENT,
      outcome: "denied",
      actorBetterAuthUserId: caller.betterAuthUserId,
      reason: problem,
      request,
      requestId,
      metadata: {
        target,
        targetId,
        callerKind: caller.kind,
        credential: credential ? `${credential.kind}:${credential.id}` : null,
      },
    });
    return {
      ok: false,
      response: problemResponse("forbidden", 403, request, {
        requestId,
        detail: `Only the platform client, holding exactly ${PLATFORM_VOICE_LOOKUP_SCOPE}, may read this.`,
      }),
    };
  }
  return { ok: true, grant: { caller, requestId, clientRowId: credential!.id } };
}

/**
 * Why `caller` is not the platform client that holds exactly `scope`, or null
 * when it is. Also the check of the provisioning client (ADR-0005).
 */
export async function platformCallerProblem(
  caller: ResolvedCaller,
  scope: PlatformScope,
): Promise<string | null> {
  const credential = caller.jwt?.credential ?? null;
  if (caller.kind !== "jwt" || !credential || credential.kind !== "oauth_client") {
    return "not_platform_client";
  }
  if (solePlatformScope(caller.grantedScopes) !== scope) return "not_platform_scope";
  const client = await db
    .selectFrom("app_oauth_clients")
    .select(["status", "organization_id", "scopes"])
    .where("id", "=", credential.id)
    .executeTakeFirst();
  if (
    !client ||
    client.status !== "active" ||
    client.organization_id !== null ||
    solePlatformScope(client.scopes) !== scope
  ) {
    return "not_platform_client";
  }
  // The client borrows its creator's identity: a creator the kit would refuse
  // (not active, no active membership) stops it, as a banned one already has
  // (the resolver refuses a banned principal). The token endpoint applied the
  // same gate when it minted.
  if (decideSecureAccess(caller.access.status, caller.access.membershipStatus) !== "allow") {
    return "platform_principal_inactive";
  }
  return null;
}

/** Records one answered lookup (rule 12, "records every use"). */
export async function auditPlatformLookup(
  request: NextRequest,
  grant: PlatformLookupGrant,
  input: {
    target: PlatformLookupTarget;
    targetId: string;
    /** What was answered: the organization's status, `user`, or `not_found`. */
    answer: string;
    organizationId?: string | null;
  },
): Promise<void> {
  await auditEvent({
    eventType: AUDIT_EVENT,
    outcome: "success",
    actorBetterAuthUserId: grant.caller.betterAuthUserId,
    // Only a live organization can be referenced; a deleted one's ID stays in
    // metadata.
    organizationId: input.organizationId ?? null,
    request,
    requestId: grant.requestId,
    metadata: {
      target: input.target,
      targetId: input.targetId,
      answer: input.answer,
      credential: `oauth_client:${grant.clientRowId}`,
    },
  });
}
