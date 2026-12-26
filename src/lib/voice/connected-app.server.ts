import "server-only";
import { createLocalJWKSet, jwtVerify, type JSONWebKeySet } from "jose";
import { db } from "@/db/database";
import { isBetterAuthUserBanned } from "@/lib/api-auth/ban-status.server";
import { decideSecureAccess, getUserAccessContext } from "@/lib/auth-status";
import { getServerEnv } from "@/lib/env";
import { boundedName } from "@/lib/voice/organization-lookup.server";
import { voiceConnectorForAudience, type VoiceConnectorKind } from "@/lib/voice/connector";
import { isVoiceOperatorPermission, isVoicePermission } from "@/lib/voice/permissions";

/**
 * The token exchange behind Voice's connectors (ADR-0003 "The connected-app
 * exchange"; the spec's rule on the token exchange): who approved the app that
 * holds this token, and in which organizations that person can use Voice.
 */

export interface ConnectedAppSubject {
  /** The approval's id: the Voice token's `cid`, stable while the app stays connected. */
  approvalId: string;
  betterAuthUserId: string;
  clientId: string;
  connector: VoiceConnectorKind;
}

/**
 * Verifies an access token this kit's OAuth provider issued for one of Voice's
 * connectors, and that the person has not disconnected the app since. `null`
 * for every other token: the caller answers one refusal for all of them.
 */
export async function verifyConnectedAppToken(token: string): Promise<ConnectedAppSubject | null> {
  const env = getServerEnv();
  if (!env.OAUTH_PROVIDER_ENABLED || !env.VOICE_PUBLIC_ORIGIN) return null;
  // Lazy, as in `ban-status.server.ts`: the credential grants never need it.
  const { auth } = await import("@/lib/auth");
  const { oauthProviderIssuer } = await import("@/lib/oauth-provider/plugins");
  const keys = (await auth.api.getJwks()) as unknown as JSONWebKeySet;
  let payload: Awaited<ReturnType<typeof jwtVerify>>["payload"];
  try {
    ({ payload } = await jwtVerify(token, createLocalJWKSet(keys), {
      issuer: oauthProviderIssuer(env.BETTER_AUTH_URL),
      requiredClaims: ["sub", "exp", "client_id"],
    }));
  } catch {
    return null;
  }
  const connector = voiceConnectorForAudience(payload.aud, env.VOICE_PUBLIC_ORIGIN);
  const { sub, client_id: clientId } = payload;
  if (!connector || !sub || typeof clientId !== "string") return null;
  const approval = await db
    .selectFrom("oauthConsent")
    .select("id")
    .where("userId", "=", sub)
    .where("clientId", "=", clientId)
    .executeTakeFirst();
  if (!approval) return null;
  return { approvalId: approval.id, betterAuthUserId: sub, clientId, connector };
}

export interface VoiceOrganizationRef {
  id: string;
  name: string;
}

/** The most organizations one answer lists (the spec's `organizations`). */
export const CONNECTED_APP_ORGANIZATION_LIMIT = 100;

/**
 * The organizations the person can use a connector in: an active member of an
 * active organization, holding there now at least one of the Voice keys the
 * connector serves. By name. The operator connector serves the operator's own
 * organization and its two keys only. A banned person has none.
 */
export async function voiceOrganizationsOf(
  betterAuthUserId: string,
  connector: VoiceConnectorKind,
  operatorOrgId: string | null,
): Promise<VoiceOrganizationRef[]> {
  if (connector === "operator" && operatorOrgId === null) return [];
  if (await isBetterAuthUserBanned(betterAuthUserId)) return [];
  let query = db
    .selectFrom("app_organization_memberships as m")
    .innerJoin("app_users as u", "u.id", "m.app_user_id")
    .innerJoin("app_organizations as o", "o.id", "m.organization_id")
    .select(["o.id as id", "o.name as name"])
    .where("u.better_auth_user_id", "=", betterAuthUserId)
    .where("u.status", "=", "active")
    .where("m.status", "=", "active")
    .where("o.status", "=", "active")
    .orderBy("o.name", "asc")
    .orderBy("o.id", "asc")
    .limit(CONNECTED_APP_ORGANIZATION_LIMIT);
  if (connector === "operator") query = query.where("o.id", "=", operatorOrgId);
  const memberships = await query.execute();
  const usable: VoiceOrganizationRef[] = [];
  // One at a time: a person is in a few organizations, and this holds one connection.
  for (const { id, name } of memberships) {
    const access = await getUserAccessContext(betterAuthUserId, { organizationId: id });
    if (decideSecureAccess(access.status, access.membershipStatus) !== "allow") continue;
    const usesVoice = access.permissions.some(
      (key) =>
        isVoicePermission(key) && isVoiceOperatorPermission(key) === (connector === "operator"),
    );
    if (usesVoice) usable.push({ id, name: boundedName(name) });
  }
  return usable;
}
