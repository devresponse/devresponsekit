/**
 * DevResponse Voice tokens (ADR-0003; the token spec's rules 2 to 6 and 11,
 * docs/contracts/voice/kit-token.json).
 *
 * The token endpoint mints a Voice token when a request names Voice's resource
 * (`VOICE_PUBLIC_ORIGIN` + `/v1`). Unlike a kit token, its `scope` is never a
 * copy of what a credential stores: it is worked out at mint time from the
 * Voice keys the person holds in the organization at that moment, narrowed by
 * the credential and the request, so a key taken away stops working in Voice
 * within one token lifetime.
 *
 * Pure: no IO, so the route, the tests and the spec checks share it.
 */
import { scopesAuthorize } from "@/lib/api-auth/scopes";
import {
  VOICE_PERMISSION_KEYS,
  isVoiceOperatorPermission,
  isVoicePermission,
} from "@/lib/voice/permissions";

/** `aud` of every Voice token: one string, never an array (rule 2). */
export const VOICE_AUDIENCE = "devresponse-voice";

/** The longest a Voice token lives, whatever `API_JWT_ACCESS_TTL_SECONDS` says (rule 3). */
export const VOICE_MAX_LIFETIME_SECONDS = 900;

/** The path Voice's resource identifier ends with (spec `resource_path`). */
export const VOICE_RESOURCE_PATH = "/v1";

/** Voice's RFC 8707 resource identifier: its public origin plus `/v1` (rule 11). */
export function voiceResourceIdentifier(voiceOrigin: string): string {
  let end = voiceOrigin.length;
  while (end > 0 && voiceOrigin[end - 1] === "/") end--;
  return `${voiceOrigin.slice(0, end)}${VOICE_RESOURCE_PATH}`;
}

/**
 * True when a requested scope entry can name Voice keys: an exact key or a
 * wildcard that covers one (`voice.*`, `voice.calls.*`, `*`). Anything else in
 * a Voice token request is refused as `invalid_scope`, as the kit refuses a
 * scope a credential does not hold.
 */
export function isVoiceScopeRequest(scope: string): boolean {
  if (isVoicePermission(scope)) return true;
  return scope.endsWith("*") && VOICE_PERMISSION_KEYS.some((key) => scopesAuthorize([scope], key));
}

export interface VoiceScopeInput {
  /** What the person in `sub` holds in `org` right now (`getUserAccessContext`). */
  heldPermissions: ReadonlyArray<string>;
  /** The API key's or OAuth client's stored scopes; `null` for the session grant. */
  credentialScopes: ReadonlyArray<string> | null;
  /** The request's `scope` parameter, split; empty means "everything allowed". */
  requestedScopes: ReadonlyArray<string>;
  /** The token's `org`. */
  organizationId: string;
  /**
   * `VOICE_OPERATOR_ORG_ID`, or null when unset or when this grant never
   * carries the operator keys (a connected app's organization connector).
   */
  operatorOrgId: string | null;
}

/**
 * The Voice token's `scope`, as exact keys in the spec's order (rules 4 to 6):
 * the Voice keys the person holds, kept only where the credential's scopes and
 * the request's scope both cover them (wildcards expand here, so the claim
 * never carries one), and the two operator keys only when `org` is the
 * operator organization. Never any other kit scope, so `*` and `voice.*`
 * cannot add one (rule 4).
 */
export function voiceScope(input: VoiceScopeInput): string[] {
  const held = new Set(input.heldPermissions);
  const isOperatorOrg =
    input.operatorOrgId !== null && input.organizationId === input.operatorOrgId;
  return VOICE_PERMISSION_KEYS.filter(
    (key) =>
      held.has(key) &&
      (isOperatorOrg || !isVoiceOperatorPermission(key)) &&
      scopesAuthorize(input.credentialScopes, key) &&
      (input.requestedScopes.length === 0 || scopesAuthorize(input.requestedScopes, key)),
  );
}
