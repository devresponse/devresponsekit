/**
 * The permission keys that depend on an organization's plan (ADR-0006 in
 * docs/architecture.md): `voice.plan.<feature>`, one for each feature that a
 * tier of DevResponse Voice can unlock.
 *
 * Two roles must hold such a key before a person has it: a role of their own,
 * and the plan role of the organization (`app_organization_plans`), which
 * Voice's billing writes through `PUT /api/v1/organizations/{id}/plan`. The
 * check is in `getUserAccessContext`. Every other key, Voice's ten included,
 * never depends on a plan.
 *
 * They are not in the token contract (`permissions.ts`), so a Voice token does
 * not carry them: Voice itself refuses what a tier lacks, at once. They tell
 * the products that read the kit's permissions.
 *
 * Pure: no IO and no `server-only`, so seeds, scripts and tests import it.
 */
export const VOICE_PLAN_PERMISSION_PREFIX = "voice.plan.";

/** Voice's `PLAN_FEATURES` in its order, each with its key's description. */
export const VOICE_PLAN_FEATURES = {
  texts: "Send and answer text messages, when the organization's plan includes them",
  email: "Send and answer email, when the organization's plan includes it",
  contacts: "Keep contacts, when the organization's plan includes them",
  webhooks: "Set up webhooks, when the organization's plan includes them",
  outbound: "Place outbound calls, when the organization's plan includes them",
  campaigns: "Run calling campaigns, when the organization's plan includes them",
  own_keys: "Use the organization's own vendor keys, when its plan includes them",
  one_time_codes:
    "Send one-time codes for other systems, when the organization's plan includes them",
} as const;
export type VoicePlanFeature = keyof typeof VOICE_PLAN_FEATURES;

export const VOICE_PLAN_PERMISSION_CATALOG: ReadonlyArray<{ key: string; description: string }> =
  Object.entries(VOICE_PLAN_FEATURES).map(([feature, description]) => ({
    key: `${VOICE_PLAN_PERMISSION_PREFIX}${feature}`,
    description,
  }));

export const VOICE_PLAN_PERMISSION_KEYS: ReadonlyArray<string> = VOICE_PLAN_PERMISSION_CATALOG.map(
  (p) => p.key,
);

/** The key of one feature. */
export function planPermission(feature: VoicePlanFeature): string {
  return `${VOICE_PLAN_PERMISSION_PREFIX}${feature}`;
}

/** True for a key that counts only while the organization's plan includes it. */
export function dependsOnPlan(key: string): boolean {
  return key.startsWith(VOICE_PLAN_PERMISSION_PREFIX);
}
