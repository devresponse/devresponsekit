import { SHELL_BASELINE_PERMISSION } from "@/lib/admin/permissions";
import { VOICE_MEMBER_PERMISSION_KEYS } from "@/lib/voice/permissions";
import { VOICE_PLAN_PERMISSION_KEYS, planPermission } from "@/lib/voice/plan-permissions";

/**
 * The roles of a provisioned organization. A new one gets the first four
 * (ADR-0006): each holds the plan's keys for its own work, which count once the
 * organization's plan includes them. `admin` and `member` are the two that
 * organizations had before; one is still made when a member is sent with it.
 *
 * Pure: no IO.
 */
export const PROVISIONED_ROLES = {
  owner: {
    name: "Owner",
    permissions: [
      SHELL_BASELINE_PERMISSION,
      "admin.users.read",
      "admin.users.manage",
      "admin.audit.read",
      ...VOICE_MEMBER_PERMISSION_KEYS,
      ...VOICE_PLAN_PERMISSION_KEYS,
    ],
  },
  manager: {
    name: "Manager",
    permissions: [
      SHELL_BASELINE_PERMISSION,
      "voice.calls.read",
      "voice.calls.manage",
      "voice.agents.manage",
      "voice.knowledge.manage",
      "voice.outbound.manage",
      "voice.billing.read",
      planPermission("texts"),
      planPermission("email"),
      planPermission("contacts"),
      planPermission("outbound"),
      planPermission("campaigns"),
      planPermission("one_time_codes"),
    ],
  },
  staff: {
    name: "Staff",
    permissions: [
      SHELL_BASELINE_PERMISSION,
      "voice.calls.read",
      "voice.calls.manage",
      planPermission("texts"),
      planPermission("email"),
      planPermission("contacts"),
    ],
  },
  billing: {
    name: "Billing",
    permissions: [SHELL_BASELINE_PERMISSION, "voice.billing.read", "voice.billing.manage"],
  },
  admin: {
    name: "Administrator",
    permissions: [
      SHELL_BASELINE_PERMISSION,
      "admin.users.read",
      "admin.users.manage",
      "admin.audit.read",
    ],
  },
  member: { name: "Member", permissions: [SHELL_BASELINE_PERMISSION] },
} as const;
export type ProvisionedRole = keyof typeof PROVISIONED_ROLES;
export const PROVISIONED_ROLE_KEYS = Object.keys(PROVISIONED_ROLES) as [
  ProvisionedRole,
  ...ProvisionedRole[],
];
/** What every provisioned organization has. */
export const STARTING_ROLES: readonly ProvisionedRole[] = ["owner", "manager", "staff", "billing"];
