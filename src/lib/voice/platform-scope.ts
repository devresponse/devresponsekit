/**
 * The platform OAuth client's one scope (ADR-0003; token spec rule 10,
 * docs/contracts/voice/kit-token.json `endpoints.organization.kit_scope`).
 *
 * DevResponse Voice reads `GET /api/v1/organizations/{id}` and
 * `GET /api/v1/users/{id}` with one OAuth client that holds this scope and no
 * other. It is the one exception to the kit's rule that a machine credential
 * reaches only its own organization, so it is kept apart from every other
 * scope:
 *
 * - It is not in `API_SCOPE_CATALOG` and is not a permission, so no API key,
 *   no ordinary OAuth client and no person can be given it, and no route that
 *   checks a permission accepts it.
 * - It is matched only literally ({@link isPlatformLookupScopeSet}), never
 *   through a wildcard: a `*` credential does not reach the lookups.
 * - The caller resolver refuses a credential carrying it on every route but
 *   the two lookups (`allowPlatformLookup` in `resolve-caller.server.ts`).
 *
 * Pure: no IO.
 */

/** The scope that opens the two Voice lookups, and nothing else. */
export const PLATFORM_VOICE_LOOKUP_SCOPE = "platform.voice.lookup";

/** True when `scopes` names the platform scope at all, alone or not. */
export function carriesPlatformLookupScope(scopes: ReadonlyArray<string> | null): boolean {
  return scopes !== null && scopes.includes(PLATFORM_VOICE_LOOKUP_SCOPE);
}

/**
 * True when `scopes` is exactly the platform scope: the only shape a platform
 * client may have (rule 10, "holds their kit_scope and no other scope").
 */
export function isPlatformLookupScopeSet(scopes: ReadonlyArray<string> | null): boolean {
  return scopes !== null && scopes.length === 1 && scopes[0] === PLATFORM_VOICE_LOOKUP_SCOPE;
}
