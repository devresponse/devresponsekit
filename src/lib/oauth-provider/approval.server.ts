import "server-only";
import { db } from "@/db/database";
import { isLoopbackHost } from "@/lib/env-validators";
import { clientHost, configuredResources } from "@/lib/oauth-provider/connected-apps.server";
import type { PageSearchParams } from "@/lib/oauth-provider/connect-return";

/** What the approval page tells the person before they decide. */
export interface ApprovalRequest {
  /** The app's own name for itself, shortened. */
  appName: string;
  /** The host that vouches for the app. */
  appHost: string;
  services: { name: string; permissions: string[] }[];
  /** It asks for a refresh token, i.e. access until disconnected. */
  staysConnected: boolean;
  /** Where the browser goes with the answer: a host, or a custom scheme. */
  returnsTo: string;
  /** The answer goes to a program on this computer, which no host vouches for. */
  returnsToThisComputer: boolean;
}

const MAX_APP_NAME = 80;

/**
 * Describes the request in the approval page's query, or `null` when it cannot
 * be shown honestly: a missing parameter, an unknown app, or a service or
 * scope this deployment does not configure.
 *
 * The query's signature is not checked here. A made-up query can only draw a
 * page whose Approve button fails, because the approval route has the provider
 * verify the signature before it records anything.
 */
export async function describeApprovalRequest(
  params: PageSearchParams,
): Promise<ApprovalRequest | null> {
  const { client_id: clientId, redirect_uri: redirectUri, scope, sig } = params;
  if (typeof clientId !== "string" || typeof redirectUri !== "string") return null;
  if (typeof scope !== "string" || typeof sig !== "string") return null;
  if (!URL.canParse(redirectUri)) return null;

  const requested = (Array.isArray(params.resource) ? params.resource : [params.resource]).filter(
    (value): value is string => typeof value === "string" && value.length > 0,
  );
  const configured = configuredResources();
  const resources = requested.map((value) => configured.find((r) => r.resource === value));
  if (resources.length === 0) return null;

  const scopes = scope.split(" ").filter(Boolean);
  const services: ApprovalRequest["services"] = [];
  for (const resource of resources) {
    if (!resource) return null;
    services.push({
      name: resource.name,
      permissions: scopes.flatMap((name) => resource.scopes[name] ?? []),
    });
  }
  const explained = new Set(resources.flatMap((r) => (r ? Object.keys(r.scopes) : [])));
  if (scopes.some((name) => name !== "offline_access" && !explained.has(name))) return null;

  const client = await db
    .selectFrom("oauthClient")
    .select(["name"])
    .where("clientId", "=", clientId)
    .executeTakeFirst();
  if (!client) return null;

  const target = new URL(redirectUri);
  const overWeb = target.protocol === "https:" || target.protocol === "http:";
  const appHost = clientHost(clientId);
  const name = client.name?.trim() || appHost;
  return {
    appName: name.length > MAX_APP_NAME ? `${name.slice(0, MAX_APP_NAME)}…` : name,
    appHost,
    services,
    staysConnected: scopes.includes("offline_access"),
    returnsTo: overWeb ? target.host : target.protocol,
    returnsToThisComputer: !overWeb || isLoopbackHost(target.hostname),
  };
}
