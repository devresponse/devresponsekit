/**
 * A plan role is a tier of DevResponse Voice as a role (ADR-0006): a global
 * role whose key is `plan.<tier>.v<version>`, held by an organization and not
 * by a person. Only `PUT /api/v1/organizations/{id}/plan` writes one, so the
 * console shows it and refuses to change it.
 *
 * Pure: no IO.
 */
export const PLAN_ROLE_PREFIX = "plan.";

export function planRoleKey(plan: { key: string; version: number }): string {
  return `${PLAN_ROLE_PREFIX}${plan.key}.v${plan.version}`;
}

/** True for a plan role, and for a global key that nobody else may take. */
export function isPlanRole(role: { organization_id: string | null; key: string }): boolean {
  return role.organization_id === null && role.key.startsWith(PLAN_ROLE_PREFIX);
}
