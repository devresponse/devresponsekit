/**
 * DevResponse Voice permission catalog (Voice design 10.9; the kit's copy of
 * the token contract, `docs/contracts/voice/kit-token.json`, version 5).
 *
 * Roles grant Voice access and Voice tokens carry it: the kit stores the
 * eleven `voice.*` keys as ordinary `app_permissions` rows, so they are assigned
 * through roles like every other key, and the token endpoint copies the ones a
 * person holds into a Voice token's `scope` (ADR-0003 in docs/architecture.md).
 *
 * They are deliberately NOT part of `ADMIN_PERMISSION_CATALOG`. That list is
 * the administrator console's gate (`canAccessAdminConsole`, the console
 * layout) and the Platform Administrator role's automatic grant, so a key in it
 * would make a receptionist who may only read calls an "org admin" of the kit,
 * and would hand the two operator keys to every Platform Administrator.
 *
 * Pure: no IO and no `server-only`, so seeds, scripts and tests import it.
 */

export interface VoicePermissionDescriptor {
  key: string;
  /** English, at most {@link VOICE_PERMISSION_DESCRIPTION_MAX_LENGTH} characters. */
  description: string;
}

/** The spec's limit on a description's length (Voice QUESTIONS.md Q210). */
export const VOICE_PERMISSION_DESCRIPTION_MAX_LENGTH = 200;

/**
 * The eleven keys in the spec's order, with its English descriptions verbatim.
 * `tests/unit/voice-permissions.test.ts` compares this list with the spec copy,
 * and migrations `0003-voice-permissions.sql` and
 * `0007-voice-enrolments-permission.sql` seed the same rows.
 */
export const VOICE_PERMISSION_CATALOG: ReadonlyArray<VoicePermissionDescriptor> = [
  {
    key: "voice.calls.read",
    description:
      "Read calls, transcripts, recordings, messages and appointments. With voice.agents.manage, also delete calls and appointments for good",
  },
  {
    key: "voice.calls.manage",
    description:
      "Handle calls: read them, update messages, create and change appointments, archive calls. Turning on a reminder call also needs voice.outbound.manage",
  },
  {
    key: "voice.agents.manage",
    description:
      "Configure agents, their facts and greetings. Also needs voice.billing.manage to buy or release numbers, voice.outbound.manage to change Voice settings, and voice.calls.read to delete call records",
  },
  {
    key: "voice.knowledge.manage",
    description: "Upload, read, reprocess and delete knowledge documents, and search them",
  },
  {
    key: "voice.outbound.manage",
    description:
      "Run outbound calling: contacts, consents, do-not-call, call tasks and campaigns. Changing Voice settings also needs voice.agents.manage, and a reminder call voice.calls.manage",
  },
  {
    key: "voice.credentials.manage",
    description:
      "Manage the organization's own vendor keys and its webhooks, and read its audit log",
  },
  {
    key: "voice.billing.read",
    description: "See plans, the billing account, usage, invoices and billing history",
  },
  {
    key: "voice.billing.manage",
    description:
      "Buy, change or cancel a plan, set the overage cap and open the billing portal. Buying numbers also needs voice.agents.manage; operator billing changes also need voice.ops.manage",
  },
  {
    key: "voice.enrolments.manage",
    description:
      "For another DevResponse product's own server only: open the account of a business that product verified. It counts only in an organization Voice is set up to trust",
  },
  {
    key: "voice.ops.read",
    description:
      "Operator, in the DevResponse organization only: read every organization and the platform's vendors, jobs and health; act as an organization read-only",
  },
  {
    key: "voice.ops.manage",
    description:
      "Operator, in the DevResponse organization only: manage organizations, vendors, drills and jobs, and act as an organization. Billing changes also need voice.billing.manage",
  },
] as const;

/** Every Voice key, in the spec's order. */
export const VOICE_PERMISSION_KEYS: ReadonlyArray<string> = VOICE_PERMISSION_CATALOG.map(
  (p) => p.key,
);

/**
 * The two operator keys (spec `operator_permissions`, rule 6). They reach every
 * customer through Voice's `/v1/ops`, so only a super admin gives them, one
 * person at a time, through a role in the operator's own organization; no role
 * receives them automatically, and a token carries them only for that
 * organization. See `src/lib/voice/operator-keys.ts`.
 */
export const VOICE_OPERATOR_PERMISSIONS: ReadonlyArray<string> = [
  "voice.ops.read",
  "voice.ops.manage",
];

/**
 * For another DevResponse product's own server, such as AlloPages' (the spec's
 * last rule): it opens a business's account in Voice. No role receives it
 * automatically; whoever sets the product up gives it to the product's OAuth
 * client. Voice takes it only from the organizations it is configured to trust,
 * so a role that holds it elsewhere opens nothing.
 */
export const VOICE_PRODUCT_PERMISSIONS: ReadonlyArray<string> = ["voice.enrolments.manage"];

/** The eight keys for an organization's own people, which the kit's roles are made from. */
export const VOICE_MEMBER_PERMISSION_KEYS: ReadonlyArray<string> = VOICE_PERMISSION_KEYS.filter(
  (key) => !VOICE_OPERATOR_PERMISSIONS.includes(key) && !VOICE_PRODUCT_PERMISSIONS.includes(key),
);

const VOICE_KEY_SET: ReadonlySet<string> = new Set(VOICE_PERMISSION_KEYS);
const OPERATOR_KEY_SET: ReadonlySet<string> = new Set(VOICE_OPERATOR_PERMISSIONS);

/** True for exactly one of the eleven catalog keys (never a wildcard). */
export function isVoicePermission(key: string): boolean {
  return VOICE_KEY_SET.has(key);
}

/** True for `voice.ops.read` and `voice.ops.manage`. */
export function isVoiceOperatorPermission(key: string): boolean {
  return OPERATOR_KEY_SET.has(key);
}
