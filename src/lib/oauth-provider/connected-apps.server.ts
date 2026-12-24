import "server-only";
import { db } from "@/db/database";
import { auditEvent } from "@/lib/audit.server";
import { getServerEnv } from "@/lib/env";
import {
  parseOAuthProviderResources,
  type OAuthProviderResource,
} from "@/lib/oauth-provider/config";

/**
 * Reads and ends the approvals a person gave to outside apps (ADR-0004).
 *
 * An approval is the provider plugin's `oauthConsent` row. Deleting it is what
 * cuts an app off: every token issue reads it (`plugins.ts`). An access token
 * already issued keeps working until it expires, at most 15 minutes later,
 * because the service checks its signature and asks nobody.
 */

/** The configured services. `env.ts` has already refused a value that does not parse. */
export function configuredResources(): OAuthProviderResource[] {
  const env = getServerEnv();
  const parsed = parseOAuthProviderResources(env.OAUTH_PROVIDER_RESOURCES, {
    production: env.NODE_ENV === "production",
  });
  return parsed.ok ? parsed.value : [];
}

export interface ConnectedApp {
  /** The approval's id. */
  id: string;
  clientId: string;
  /** The name the app gives itself, or its host. */
  name: string;
  /** The host that vouches for the app: the one part it cannot make up. */
  host: string;
  resources: string[];
  scopes: string[];
  approvedAt: Date;
}

/** The host of a client metadata document URL; the raw id if it is not a URL. */
export function clientHost(clientId: string): string {
  return URL.canParse(clientId) ? new URL(clientId).hostname : clientId;
}

export async function listConnectedApps(betterAuthUserId: string): Promise<ConnectedApp[]> {
  const rows = await db
    .selectFrom("oauthConsent as c")
    .innerJoin("oauthClient as a", "a.clientId", "c.clientId")
    .select(["c.id", "c.clientId", "c.resources", "c.scopes", "c.updatedAt", "a.name"])
    .where("c.userId", "=", betterAuthUserId)
    .orderBy("c.updatedAt", "desc")
    .execute();
  return rows.map((row) => ({
    id: row.id,
    clientId: row.clientId,
    name: row.name || clientHost(row.clientId),
    host: clientHost(row.clientId),
    resources: row.resources ?? [],
    scopes: row.scopes,
    approvedAt: row.updatedAt,
  }));
}

/**
 * Deletes the approval first, so a refresh that runs meanwhile already fails,
 * then the tokens behind it. Through Better Auth's adapter: the kit never
 * writes the vendor's tables with Kysely.
 */
async function deleteApproval(approval: {
  id: string;
  clientId: string;
  userId: string;
}): Promise<boolean> {
  // Lazy, as in `ban-status.server.ts`: the auth instance itself reaches this
  // module through the credential eviction.
  const { auth } = await import("@/lib/auth");
  const { adapter } = await auth.$context;
  const deleted = await adapter.deleteMany({
    model: "oauthConsent",
    where: [
      { field: "id", value: approval.id },
      { field: "userId", value: approval.userId },
    ],
  });
  for (const model of ["oauthAccessToken", "oauthRefreshToken"]) {
    await adapter.deleteMany({
      model,
      where: [
        { field: "userId", value: approval.userId },
        { field: "clientId", value: approval.clientId },
      ],
    });
  }
  return deleted > 0;
}

/** Ends one of the person's own approvals; `null` when it is not theirs or is already gone. */
export async function disconnectApp(
  betterAuthUserId: string,
  approvalId: string,
): Promise<{ clientId: string } | null> {
  const approval = await db
    .selectFrom("oauthConsent")
    .select(["id", "clientId"])
    .where("id", "=", approvalId)
    .where("userId", "=", betterAuthUserId)
    .executeTakeFirst();
  if (!approval) return null;
  const deleted = await deleteApproval({ ...approval, userId: betterAuthUserId });
  return deleted ? { clientId: approval.clientId } : null;
}

export interface DisconnectAllInput {
  betterAuthUserId: string;
  appUserId: string;
  /** Recorded as `metadata.reason`: `password_reset`, `account_status`, … */
  reason: string;
  actorBetterAuthUserId: string;
  request?: { headers: Headers };
  requestId?: string | null;
}

/**
 * Ends every approval of the account, with one audit row each. Idempotent, and
 * throws on failure, like the credential eviction that calls it.
 */
export async function disconnectAllApps(input: DisconnectAllInput): Promise<string[]> {
  const approvals = await db
    .selectFrom("oauthConsent")
    .select(["id", "clientId"])
    .where("userId", "=", input.betterAuthUserId)
    .execute();
  const disconnected: string[] = [];
  for (const approval of approvals) {
    const deleted = await deleteApproval({ ...approval, userId: input.betterAuthUserId });
    if (!deleted) continue;
    disconnected.push(approval.clientId);
    await auditEvent({
      eventType: "connected_app.revoked",
      outcome: "success",
      actorBetterAuthUserId: input.actorBetterAuthUserId,
      appUserId: input.appUserId,
      request: input.request,
      requestId: input.requestId ?? null,
      metadata: { clientId: approval.clientId, reason: input.reason },
    });
  }
  return disconnected;
}
