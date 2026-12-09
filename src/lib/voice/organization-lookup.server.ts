import "server-only";
import { db } from "@/db/database";
import { isBetterAuthUserBanned } from "@/lib/api-auth/ban-status.server";
import { decideSecureAccess, getUserAccessContext } from "@/lib/auth-status";
import { ACTIVE_ORGANIZATION_STATUS } from "@/lib/validation/organizations";

/**
 * What DevResponse Voice's two lookups answer (ADR-0003; token spec rules 11
 * to 13, schemas `organization_response` and `user_response`).
 */

/** The spec's `organization.name` and `user.display_name` limit. */
export const VOICE_LOOKUP_NAME_MAX_LENGTH = 200;

export type VoiceOrganizationStatus = "active" | "suspended" | "deleted";

export interface VoicePersonRef {
  user_id: string;
}

export interface VoiceOrganization {
  id: string;
  name: string;
  status: VoiceOrganizationStatus;
  owners: VoicePersonRef[];
  billing_managers: VoicePersonRef[];
  call_readers: VoicePersonRef[];
}

export interface VoiceUser {
  id: string;
  primary_email: string;
  display_name: string | null;
}

/** Rule 11: active is active; pending, suspended and archived are suspended. */
export function voiceOrganizationStatus(kitStatus: string): VoiceOrganizationStatus {
  return kitStatus === ACTIVE_ORGANIZATION_STATUS ? "active" : "suspended";
}

/** Cut to the spec's 200 characters, by code point so no surrogate is split. */
export function boundedName(name: string): string {
  const points = Array.from(name);
  return points.length <= VOICE_LOOKUP_NAME_MAX_LENGTH
    ? name
    : points.slice(0, VOICE_LOOKUP_NAME_MAX_LENGTH).join("");
}

/** Rule 12: the three lists, from what a member holds in the organization. */
export function voiceRoles(permissions: ReadonlyArray<string>): {
  owner: boolean;
  billingManager: boolean;
  callReader: boolean;
} {
  const held = new Set(permissions);
  return {
    owner: held.has("voice.credentials.manage") || held.has("admin.users.manage"),
    billingManager: held.has("voice.billing.manage"),
    callReader: held.has("voice.calls.read") || held.has("voice.calls.manage"),
  };
}

/** How many members are resolved at once. */
const MEMBER_CONCURRENCY = 8;

/**
 * Reads one organization for Voice, or `null` for an ID the kit never had.
 * A deleted organization is answered from `app_deleted_organizations`.
 */
export async function readVoiceOrganization(id: string): Promise<VoiceOrganization | null> {
  const org = await db
    .selectFrom("app_organizations")
    .select(["id", "name", "status"])
    .where("id", "=", id)
    .executeTakeFirst();
  if (!org) {
    const deleted = await db
      .selectFrom("app_deleted_organizations")
      .select(["id", "name"])
      .where("id", "=", id)
      .executeTakeFirst();
    if (!deleted) return null;
    return {
      id: deleted.id,
      name: boundedName(deleted.name),
      status: "deleted",
      owners: [],
      billing_managers: [],
      call_readers: [],
    };
  }

  const status = voiceOrganizationStatus(org.status);
  const lists = status === "active" ? await voicePeople(org.id) : emptyLists();
  return { id: org.id, name: boundedName(org.name), status, ...lists };
}

function emptyLists() {
  return { owners: [], billing_managers: [], call_readers: [] } as Pick<
    VoiceOrganization,
    "owners" | "billing_managers" | "call_readers"
  >;
}

/**
 * The organization's active members, each resolved as the kit resolves them
 * for any request in that organization (`getUserAccessContext` with the
 * organization bound): direct and group roles, the super admin expansion,
 * F-09's organization status. A member the kit would refuse (not active, a
 * blocked membership, banned) is in no list. Ordered by user ID so the answer
 * is stable.
 */
async function voicePeople(organizationId: string) {
  const members = await db
    .selectFrom("app_organization_memberships as m")
    .innerJoin("app_users as u", "u.id", "m.app_user_id")
    .select(["u.id as id", "u.better_auth_user_id as betterAuthUserId"])
    .where("m.organization_id", "=", organizationId)
    .where("m.status", "=", "active")
    .where("u.status", "=", "active")
    .orderBy("u.id", "asc")
    .execute();

  const lists = emptyLists();
  for (let start = 0; start < members.length; start += MEMBER_CONCURRENCY) {
    const batch = members.slice(start, start + MEMBER_CONCURRENCY);
    const resolved = await Promise.all(
      batch.map(async (member) => {
        if (!member.betterAuthUserId) return null;
        if (await isBetterAuthUserBanned(member.betterAuthUserId)) return null;
        const access = await getUserAccessContext(member.betterAuthUserId, { organizationId });
        if (access.appUserId !== member.id || access.organizationId !== organizationId) return null;
        if (decideSecureAccess(access.status, access.membershipStatus) !== "allow") return null;
        return { id: member.id, roles: voiceRoles(access.permissions) };
      }),
    );
    for (const person of resolved) {
      if (!person) continue;
      const ref = { user_id: person.id };
      if (person.roles.owner) lists.owners.push(ref);
      if (person.roles.billingManager) lists.billing_managers.push(ref);
      if (person.roles.callReader) lists.call_readers.push(ref);
    }
  }
  return lists;
}

/**
 * Reads one person for Voice: only someone who is an active user with an
 * active membership in an active organization, the only people the three
 * lists can name. Anyone else is `null` (404), so the lookup tells Voice
 * nothing about people it has no reason to email.
 */
export async function readVoiceUser(id: string): Promise<VoiceUser | null> {
  const user = await db
    .selectFrom("app_users as u")
    .select(["u.id", "u.primary_email", "u.display_name"])
    .where("u.id", "=", id)
    .where("u.status", "=", "active")
    .where((eb) =>
      eb.exists(
        eb
          .selectFrom("app_organization_memberships as m")
          .innerJoin("app_organizations as o", "o.id", "m.organization_id")
          .select("m.id")
          .whereRef("m.app_user_id", "=", "u.id")
          .where("m.status", "=", "active")
          .where("o.status", "=", ACTIVE_ORGANIZATION_STATUS),
      ),
    )
    .executeTakeFirst();
  if (!user) return null;
  const displayName = user.display_name?.trim() ? boundedName(user.display_name) : null;
  return { id: user.id, primary_email: user.primary_email, display_name: displayName };
}
