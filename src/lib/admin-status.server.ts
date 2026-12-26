import "server-only";
import type { NextRequest } from "next/server";
import { sql, type SqlBool } from "kysely";
import { db } from "@/db/database";
import {
  scopeOrganizationId,
  userHasMembershipOutsideOrg,
  activeGlobalSuperuserGrants,
  membershipCascadeStripsLastGlobalSuperuser,
  LAST_SUPERADMIN_EVENT,
  LAST_SUPERADMIN_REASON,
  type OrgScope,
} from "@/lib/admin/access-scope.server";
import { revokeAllBetterAuthUserSessions } from "@/lib/admin/auth-admin.server";
import { mustUseRestore, USE_RESTORE_ERROR } from "@/lib/admin/deactivated-user";
import { auditEvent } from "@/lib/audit.server";
import { disconnectAllApps } from "@/lib/oauth-provider/connected-apps.server";

/**
 * Shared admin status mutation core.
 *
 * Updates the target user's status (and the status of all their
 * organization memberships) atomically and audits the change with the
 * admin event name appropriate for the action.
 *
 * Threat / contract:
 *   - This function performs NO permission check. Callers MUST gate it
 *     behind `requireAdminPermission("admin.users.manage")` (the
 *     /status route and the bulk endpoint both do). Centralizing the
 *     mutation without re-resolving the session keeps bulk batches at
 *     one session/permission check per request instead of per row. A
 *     transition to `active` of an agent service account needs
 *     `admin.clients.manage` as well, which the three callers check first
 *     (F-77, `service-account.ts`).
 *   - It DOES enforce tenant scope (AUTHZ-1): for an org admin acting on a
 *     user shared with other orgs, the mutation is confined to the actor's
 *     org membership and never changes the account-global status (except a
 *     grant may lift a still-pending account so it becomes usable). A
 *     SUPERADMIN (`scope.kind === "all"`) retains account-global authority.
 *   - It DOES enforce REVOKE-2 (the last-superadmin invariant). Every action
 *     except `approve`/`reactivate` moves the target's memberships AWAY from
 *     `active`, which is precisely what breaks the active-membership join that
 *     makes a `superuser` assignment count — the same transition the four
 *     revocation routes refuse with 409 `last_superadmin`. The check lives
 *     HERE, in the shared core, rather than in the three routes above it
 *     (`POST /api/administrator/users/[id]/status`,
 *     `POST /api/v1/users/[id]/status`, `POST /users/bulk`), so a fourth
 *     caller cannot forget it (review #444). The rank guard those routes carry
 *     already keeps an org admin off a superadmin target; this is what stops a
 *     SUPERADMIN — whom `targetOutranksActor` exempts outright — from blocking
 *     or suspending the platform's last superadmin, including themselves, and
 *     leaving nobody able to administer it.
 *   - It refuses every transition of a soft-deleted (`deactivated`) target
 *     with `use_restore` (F-57): only restore undoes a soft-delete's ban and
 *     deactivation together. The callers answer 409.
 *   - When it moves the ACCOUNT-GLOBAL status away from `active` (block,
 *     suspend), it ends every Better Auth session the account holds, and the
 *     ones it opened as someone else (F-147). If that fails after the status
 *     committed, it answers `auth_revoke_all_failed`; the callers report 502
 *     and a retry is safe.
 *   - The `reason` field is optional and surfaces in audit metadata so
 *     ops teams can answer "who blocked this user and why". Callers
 *     validate its length (max 500) at the route schema.
 */
export interface AdminStatusChangeInput {
  /** Better Auth user id of the acting administrator (audited). */
  actorBetterAuthUserId: string;
  /**
   * The actor's tenant scope (AUTHZ-1). SUPERADMIN → `{ kind: "all" }`
   * (account-global); org admin → `{ kind: "org", organizationId }` (confined
   * to that org). Derive from `resolveOrgScope(guard.access)`.
   */
  scope: OrgScope;
  /** Request context for the audit row's IP / UA / request-id. */
  request?: NextRequest | { headers: Headers };
  /** Correlation id shared with the route's other audit rows. */
  requestId?: string;
  /** `app_users.id` of the target. */
  targetAppUserId: string;
  /** Target user status to set in `app_users.status`. */
  newStatus: "active" | "blocked" | "suspended" | "deactivated";
  /** Membership status cascaded to the user's memberships. */
  newMembershipStatus: "active" | "blocked" | "suspended" | "pending_approval";
  /** Audit event name (e.g. `admin.user.approved`). */
  eventType: string;
  /** Optional operator-supplied reason, stored and audited. */
  reason?: string;
  /**
   * Optimistic-concurrency version the caller read the row at (review #44).
   *
   * When present, the mutation becomes a COMPARE-AND-SWAP: the row is claimed
   * with `updated_at` in the UPDATE's own WHERE, inside the transaction, so a
   * writer whose read is stale by the time it writes loses (`precondition_
   * failed`) instead of silently overwriting the winner. Omit for
   * last-write-wins (no `If-Match` sent, or the bulk/console paths).
   *
   * The comparison is at MILLISECOND granularity because that is the
   * granularity the ETag publishes: `updated_at` is a Postgres `timestamptz`
   * (microseconds) but arrives as a JS `Date` (milliseconds), so an exact
   * `updated_at = $1` predicate would never match a row whose stored value has
   * a sub-millisecond component.
   */
  expectedUpdatedAt?: Date;
}

export type AdminStatusChangeResult =
  | { ok: true; status: AdminStatusChangeInput["newStatus"] }
  | {
      ok: false;
      error: "not_found" | "precondition_failed" | "last_superadmin" | typeof USE_RESTORE_ERROR;
    }
  /**
   * F-147: the status change COMMITTED, but ending the account's sessions
   * failed. The revoke-all route's own code, so its localized `errors.*`
   * message applies; `cause` is for the route's 5xx capture.
   */
  | { ok: false; error: "auth_revoke_all_failed"; cause: unknown };

/** Internal signal used to roll the transaction back on a lost CAS (#44). */
class PreconditionFailedError extends Error {}

/** Internal signal used to roll the transaction back for a soft-deleted target (F-57). */
class UseRestoreError extends Error {}

/**
 * Internal signal used to roll the transaction back on a REVOKE-2 refusal
 * (review #444). Same shape as the CAS signal above: an expected outcome, not
 * a fault — the transaction rolls back untouched and the caller answers 409.
 */
class LastSuperadminError extends Error {}

export async function performAdminStatusChange(
  input: AdminStatusChangeInput,
): Promise<AdminStatusChangeResult> {
  const target = await db
    .selectFrom("app_users")
    .select(["id", "primary_email", "better_auth_user_id"])
    .where("id", "=", input.targetAppUserId)
    .executeTakeFirst();
  if (!target) {
    return { ok: false, error: "not_found" };
  }

  const orgScoped = input.scope.kind === "org";
  // For an org admin acting on a user shared with OTHER orgs, the action must
  // not change that user's access outside the actor's org (AUTHZ-1).
  const shared =
    input.scope.kind === "org"
      ? await userHasMembershipOutsideOrg(target.id, input.scope.organizationId)
      : false;
  const isGrant = input.newStatus === "active";
  // Whether the account-global status mirrors the action. One definition for
  // the write below and the session revocation after it (F-147), so the two
  // cannot disagree about which changes are account-wide.
  const accountWide = !orgScoped || !shared;

  try {
    await db.transaction().execute(async (trx) => {
      // REVOKE-2 (review #444): decide before writing anything whether this
      // transition would leave the platform with no global superuser at all.
      // Only a move AWAY from `active` can destroy a grant — `approve` /
      // `reactivate` can only ever ADD one, so they are never refused, exactly
      // as the membership PATCH route treats a status of `active`.
      //
      // The affected (user, org) pairs are read INSIDE the transaction and with
      // the SAME org confinement the membership UPDATE below applies, so the
      // predicate measures precisely the rows that are about to move: every org
      // for an account-global actor, only the actor's own org for an org admin
      // (AUTHZ-1). The grant read takes its row locks here, inside this
      // transaction, so a status change racing one of the four revocation
      // routes cannot have both sides conclude that the other's superadmin
      // survives.
      //
      // Lock order (F-56): this read runs FIRST, ahead of the claim below and
      // of every write, for a grant too. Per grant it locks the assignment,
      // membership, org and role-permission rows and only then the holder's
      // `app_users` and Better Auth `user` rows, and every other guarded path
      // reads before its transaction writes. Claiming or writing the target's
      // `app_users` row first, as this function did before F-56 added that
      // relation to the lock list, inverted the order: a concurrent guarded
      // read holding the target's membership (or the shared org row) waited on
      // that row, this function then waited on the read's rows, and Postgres
      // killed one side as a deadlock (a 500). An approve or reactivate is
      // never refused but writes the same two rows, so it takes the same locks
      // first.
      let stripsLast = false;
      if (input.newMembershipStatus === "active") {
        await activeGlobalSuperuserGrants(trx); // for its locks only
      } else {
        stripsLast = await membershipCascadeStripsLastGlobalSuperuser(
          target.id,
          trx,
          input.scope.kind === "org" ? input.scope.organizationId : undefined,
        );
      }

      // review #44: CLAIM the row before writing anything. This UPDATE
      // is the compare-and-swap — the expected version rides in its WHERE, so
      // Postgres, not application code, decides the winner:
      //
      //   - it takes the row lock, so a concurrent claim blocks here;
      //   - when the first transaction commits, the blocked one re-evaluates
      //     this predicate against the NEW row version (READ COMMITTED
      //     EvalPlanQual), finds `updated_at` moved, and updates ZERO rows.
      //
      // The previous shape read `updated_at` in the route, compared it there,
      // and then wrote unconditionally — a check-then-act with a wide window
      // in which BOTH writers passed the precondition and both wrote.
      if (input.expectedUpdatedAt) {
        const claim = await trx
          .updateTable("app_users")
          .set({ updated_at: sql`now()` })
          .where("id", "=", target.id)
          .where(sql<SqlBool>`date_trunc('milliseconds', updated_at) = ${input.expectedUpdatedAt}`)
          .executeTakeFirst();
        if (Number(claim.numUpdatedRows ?? 0) === 0) throw new PreconditionFailedError();
      }

      // F-57: a soft-deleted account leaves `deactivated` only through restore
      // (`deactivated-user.ts`). Approving one used to make it `active` while
      // its Better Auth ban, `deactivated_*` columns and membership snapshot
      // stayed, and restore then refused it. Read under the row lock, after
      // the grant read and the claim (the lock order above), so a soft-delete
      // committing meanwhile is seen here rather than overwritten.
      const current = await trx
        .selectFrom("app_users")
        .select("status")
        .where("id", "=", target.id)
        .forUpdate()
        .executeTakeFirst();
      if (current && mustUseRestore(current)) throw new UseRestoreError();

      // The refusal waits for the claim, so a stale version still answers 412
      // ahead of a 409.
      if (stripsLast) throw new LastSuperadminError();

      // Account-global status:
      //  - SUPERADMIN, or a single-org user managed by their org admin → the
      //    account status mirrors the action (unchanged behavior).
      //  - Shared user + org admin → only LIFT a still-pending account to
      //    active on a grant (so it becomes usable); never change it on a deny,
      //    which would block the user in every other org too. The lift admits
      //    the user to no other org: a restored user's memberships come back
      //    `pending_approval`, each for its own org to approve (F-152).
      if (accountWide) {
        await trx
          .updateTable("app_users")
          .set({
            status: input.newStatus,
            status_reason: input.reason ?? null,
            updated_at: sql`now()`,
          })
          .where("id", "=", target.id)
          .execute();
      } else if (isGrant) {
        await trx
          .updateTable("app_users")
          .set({ status: "active", updated_at: sql`now()` })
          .where("id", "=", target.id)
          .where("status", "=", "pending_approval")
          .execute();
      }

      // Membership status: every org for a SUPERADMIN (account-global); only
      // the actor's own org for an org admin (the AUTHZ-1 confinement). F-152:
      // the write clears the snapshot restore left on a membership it held
      // back for re-approval. Kept, a block of that membership was undone by
      // the next soft-delete and restore (the cascade skips `blocked` rows, so
      // the held-back snapshot survived and restore read it back).
      let membership = trx
        .updateTable("app_organization_memberships")
        .set({
          status: input.newMembershipStatus,
          pre_deactivation_status: null,
          updated_at: sql`now()`,
        })
        .where("app_user_id", "=", target.id);
      if (input.scope.kind === "org") {
        membership = membership.where("organization_id", "=", input.scope.organizationId);
      }
      await membership.execute();
    });
  } catch (err) {
    // A lost CAS is an expected outcome, not a fault: the transaction rolled
    // back untouched and the caller answers 412 (review #44).
    if (err instanceof PreconditionFailedError) return { ok: false, error: "precondition_failed" };
    // F-57: likewise expected; the caller answers 409 `use_restore`.
    if (err instanceof UseRestoreError) return { ok: false, error: USE_RESTORE_ERROR };
    // REVOKE-2: likewise an expected refusal. The audit row is written HERE so
    // every caller of this core — both status routes and the bulk helper —
    // records the denial with the same event/reason the four revocation routes
    // use, and the audit explorer can list every attempt with one filter.
    if (err instanceof LastSuperadminError) {
      await auditEvent({
        eventType: LAST_SUPERADMIN_EVENT,
        outcome: "denied",
        actorBetterAuthUserId: input.actorBetterAuthUserId,
        appUserId: target.id,
        organizationId: scopeOrganizationId(input.scope),
        email: target.primary_email,
        reason: LAST_SUPERADMIN_REASON,
        request: input.request,
        requestId: input.requestId,
        metadata: {
          action: "status_change",
          statusEvent: input.eventType,
          newStatus: input.newStatus,
          newMembershipStatus: input.newMembershipStatus,
          scope: input.scope.kind,
        },
      });
      return { ok: false, error: "last_superadmin" };
    }
    throw err;
  }

  // F-147: block and suspend used to write only the app's own rows. The app
  // guard turned the account away, but Better Auth still honoured its
  // sessions: `/get-session` kept rolling them forward, `/api/auth/*`
  // self-service stayed open to them, and reactivating the account brought
  // every one back, a stolen cookie included. So a change that shuts the
  // ACCOUNT out ends its sessions, and the ones it opened as someone else
  // (F-08), with the helper revoke-all uses. It runs after the commit, so a
  // refused or rolled-back change signs nobody out. A change confined to one
  // org of a shared user leaves them: a session is not tied to an org, and
  // the user is still active in the others (AUTHZ-2, as on revoke-all).
  // Reactivation needs nothing: no session outlives the block to return.
  const endsSessions = accountWide && input.newStatus !== "active";
  let revocationFailure: { cause: unknown } | null = null;
  if (endsSessions) {
    try {
      await revokeAllBetterAuthUserSessions(target.better_auth_user_id);
      // ADR-0004: apps the person approved renew their access without a
      // session. Token issue refuses them while the account is shut out; ended
      // here, reactivating the account does not bring them back either.
      await disconnectAllApps({
        betterAuthUserId: target.better_auth_user_id,
        appUserId: target.id,
        reason: "account_status",
        actorBetterAuthUserId: input.actorBetterAuthUserId,
        request: input.request,
        requestId: input.requestId,
      });
    } catch (cause) {
      revocationFailure = { cause };
    }
  }

  await auditEvent({
    eventType: input.eventType,
    outcome: "success",
    actorBetterAuthUserId: input.actorBetterAuthUserId,
    appUserId: target.id,
    // F-32: the org the change was confined to (so it reaches that org's audit
    // views); a superadmin's account-global change is a platform row.
    organizationId: scopeOrganizationId(input.scope),
    email: target.primary_email,
    reason: input.reason,
    request: input.request,
    requestId: input.requestId,
    ...(endsSessions && !revocationFailure ? { metadata: { sessionsRevoked: true } } : {}),
  });

  // The status is applied either way, and its row above says so. A failed
  // revocation is reported as a failure, as the ban and revoke-all wrappers
  // report theirs (F-08): the operator retries, which is safe, rather than
  // being told the account is shut out while its sessions live on. The row
  // carries revoke-all's own failure event, so one filter lists both.
  if (revocationFailure) {
    const { cause } = revocationFailure;
    await auditEvent({
      eventType: "admin.user.sessions_revoke_all_failed",
      outcome: "failure",
      actorBetterAuthUserId: input.actorBetterAuthUserId,
      appUserId: target.id,
      organizationId: scopeOrganizationId(input.scope),
      email: target.primary_email,
      reason: "auth_revoke_all_failed",
      request: input.request,
      requestId: input.requestId,
      metadata: {
        action: "status_change",
        statusEvent: input.eventType,
        message: cause instanceof Error ? cause.message : "unknown",
      },
    });
    return { ok: false, error: "auth_revoke_all_failed", cause };
  }

  return { ok: true, status: input.newStatus };
}
