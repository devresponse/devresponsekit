import "server-only";
import { isBetterAuthUserBanned } from "@/lib/api-auth/ban-status.server";
import { decideSecureAccess, getUserAccessContext } from "@/lib/auth-status";

/**
 * Whether a token may be issued for this account right now: the rule of the
 * secure shell and the machine API (active account, active membership in an
 * active organization, no ban).
 *
 * The provider plugin knows nothing about `app_users.status`. Without this
 * check, an app approved before a block kept renewing its access for as long
 * as its refresh token lived.
 */
export async function mayIssueTokensFor(betterAuthUserId: string): Promise<boolean> {
  if (await isBetterAuthUserBanned(betterAuthUserId)) return false;
  const access = await getUserAccessContext(betterAuthUserId);
  return decideSecureAccess(access.status, access.membershipStatus) === "allow";
}
