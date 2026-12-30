import { PLATFORM_VOICE_LOOKUP_SCOPE } from "@/lib/voice/platform-scope";

/**
 * The scope of an application that keeps its customers as organizations of the
 * kit (ADR-0005): `PUT /api/v1/organizations/{id}`, and nothing else.
 *
 * It follows the rules of Voice's `platform.voice.lookup` (ADR-0003), because
 * it also reaches past ADR-0001's "a machine credential reaches only its own
 * organization": not in `API_SCOPE_CATALOG`, not a permission, matched only
 * literally, held alone by one client without an organization that only a
 * super admin registers, and refused by the caller resolver on every route
 * that does not ask for it.
 *
 * Pure: no IO.
 */
export const ORGANIZATION_PROVISION_SCOPE = "platform.organizations.provision";

/**
 * The scope of Voice's billing, which says which plan an organization is on
 * (ADR-0006): `PUT /api/v1/organizations/{id}/plan`, and nothing else. The
 * same rules, for the same reason.
 */
export const ORGANIZATION_PLAN_SCOPE = "platform.plans.write";

/** Every scope outside the catalog that a platform client can hold. */
export const PLATFORM_SCOPES = [
  PLATFORM_VOICE_LOOKUP_SCOPE,
  ORGANIZATION_PROVISION_SCOPE,
  ORGANIZATION_PLAN_SCOPE,
] as const;
export type PlatformScope = (typeof PLATFORM_SCOPES)[number];

/** The platform scopes that `scopes` names, alone or beside others. */
export function platformScopesIn(scopes: ReadonlyArray<string> | null): PlatformScope[] {
  return scopes === null ? [] : PLATFORM_SCOPES.filter((scope) => scopes.includes(scope));
}

/** The one platform scope a platform client holds, or null for any other set of scopes. */
export function solePlatformScope(scopes: ReadonlyArray<string> | null): PlatformScope | null {
  return scopes !== null && scopes.length === 1 ? (platformScopesIn(scopes)[0] ?? null) : null;
}
