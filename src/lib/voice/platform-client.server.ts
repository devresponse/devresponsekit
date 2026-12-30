import "server-only";
import { sql } from "kysely";
import { db } from "@/db/database";
import { resolveOrgScope } from "@/lib/admin/access-scope.server";
import type { ResolvedCaller } from "@/lib/api-auth/resolve-caller.server";
import { solePlatformScope, type PlatformScope } from "@/lib/provisioning/scope";
import { PLATFORM_VOICE_LOOKUP_SCOPE } from "@/lib/voice/platform-scope";

/**
 * Who may register DevResponse Voice's platform OAuth client, and in what
 * shape (ADR-0003; token spec rule 12: "one platform OAuth client, which only
 * a super admin can create and which holds their kit_scope and no other
 * scope").
 *
 * The client reaches every organization's people, so its registration is held
 * to the strictest form the kit has:
 *
 * - a super admin, signed in at a browser (a cookie session, not a bearer
 *   credential, so no key or token can register it), and not impersonating;
 * - exactly the one scope, with no organization;
 * - the super admin as its service user, so it borrows no one else's
 *   identity and stops if they are suspended or banned;
 * - and no other active platform client (also a unique index, 0004).
 *
 * The client that provisions organizations (ADR-0005) and the one that sets
 * their plan (ADR-0006) are registered under the same rules, each with its own
 * scope: one active client for each.
 */

export type PlatformClientProblem =
  | "platform_scope_not_alone"
  | "platform_client_needs_browser_session"
  | "platform_client_impersonated"
  | "platform_client_needs_super_admin"
  | "platform_client_bound_to_organization"
  | "platform_client_service_user_not_self"
  | "platform_client_exists";

export interface PlatformClientRequest {
  scopes: ReadonlyArray<string>;
  serviceAppUserId: string;
  organizationId: string | null | undefined;
}

/** Why `caller` may not register this platform client, or null when it may. */
export async function platformClientProblem(
  caller: ResolvedCaller,
  input: PlatformClientRequest,
): Promise<PlatformClientProblem | null> {
  const scope = solePlatformScope(input.scopes);
  if (scope === null) return "platform_scope_not_alone";
  if (caller.kind !== "session" || caller.isBearer) return "platform_client_needs_browser_session";
  if (caller.impersonatorId !== null) return "platform_client_impersonated";
  if (resolveOrgScope(caller.access)?.kind !== "all") return "platform_client_needs_super_admin";
  if (input.organizationId) return "platform_client_bound_to_organization";
  if (input.serviceAppUserId !== caller.access.appUserId) {
    return "platform_client_service_user_not_self";
  }
  if (await activePlatformClientExists(scope)) return "platform_client_exists";
  return null;
}

/** True while an active client holds exactly this platform scope. */
export async function activePlatformClientExists(
  scope: PlatformScope = PLATFORM_VOICE_LOOKUP_SCOPE,
): Promise<boolean> {
  const row = await db
    .selectFrom("app_oauth_clients")
    .select("id")
    .where("status", "=", "active")
    .where("scopes", "=", sql<string[]>`array[${scope}]::text[]`)
    .limit(1)
    .executeTakeFirst();
  return row !== undefined;
}

/** True for the unique-index violation a concurrent second registration meets. */
export function isPlatformClientConflict(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const e = error as { code?: unknown; constraint?: unknown };
  return (
    e.code === "23505" &&
    (e.constraint === "app_oauth_clients_one_platform_client" ||
      e.constraint === "app_oauth_clients_one_provisioning_client" ||
      e.constraint === "app_oauth_clients_one_plans_client")
  );
}
