import { cimd } from "@better-auth/cimd";
import { fetchClientMetadataResource } from "@better-auth/cimd/node";
import { oauthProvider } from "@better-auth/oauth-provider";
import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { jwt } from "better-auth/plugins";
import type { ServerEnv } from "@/lib/env";
import {
  isAllowedClientIdUrl,
  oauthProviderScopes,
  parseOAuthProviderClientHosts,
  parseOAuthProviderResources,
} from "@/lib/oauth-provider/config";

/**
 * The OAuth provider: a person approves an outside app (Claude, ChatGPT, …)
 * to act for them (ADR-0004, docs/architecture.md).
 *
 * Authorization code with PKCE and rotating refresh tokens, for public clients
 * identified by a client metadata document (CIMD) on an allowed host. There is
 * no registration endpoint and no client secret, so there is no row an
 * anonymous caller can create beyond one per document an allowed host serves.
 *
 * This is NOT the machine API's token endpoint (`/api/v1/auth/token`), which
 * issues tokens to service accounts an administrator set up. The two have
 * different issuers, signing keys and audiences, so a token from one is never
 * accepted by the other.
 */

/** Seconds an access token lives: how long an app keeps access after a block or a disconnect. */
export const OAUTH_ACCESS_TOKEN_SECONDS = 15 * 60;

/** Seconds an unused refresh token lives; each use replaces it. */
export const OAUTH_REFRESH_TOKEN_SECONDS = 30 * 24 * 60 * 60;

/** Locale-less page paths; the locale routing adds the visitor's language. */
export const CONNECT_PATH = "/connect";
export const CONNECT_APPROVE_PATH = "/connect/approve";

/** The Better Auth endpoints the provider needs over HTTP, closed while it is off. */
export const OAUTH_PROVIDER_PATHS: readonly string[] = [
  "/oauth2/authorize",
  "/oauth2/token",
  "/oauth2/revoke",
  "/jwks",
];

/**
 * The plugin also answers discovery from its `onRequest` handler, before any
 * hook. The app serves its own copy
 * (`src/app/.well-known/oauth-authorization-server/api/auth/route.ts`), which
 * leaves out the endpoints this app closes, so the plugin's is always closed.
 */
const VENDOR_METADATA_PATH = "/.well-known/oauth-authorization-server";

/** What to add to `disabledPaths`, which the router checks before anything else runs. */
export function closedOAuthProviderPaths(enabled: boolean): string[] {
  return enabled ? [VENDOR_METADATA_PATH] : [VENDOR_METADATA_PATH, ...OAUTH_PROVIDER_PATHS];
}

/** The issuer stamped into every token as `iss`. */
export function oauthProviderIssuer(baseUrl: string): string {
  return `${baseUrl.replace(/\/$/, "")}/api/auth`;
}

/** RFC 6749 §5.2: the one error that makes a client ask its user to connect again. */
function invalidGrant(description: string): APIError {
  return new APIError("BAD_REQUEST", { error: "invalid_grant", error_description: description });
}

/**
 * Two rules on the authorization request, for browser requests only: the
 * approval route continues the same request through `auth.api`, which carries
 * no `request`.
 *
 *   1. It names a service. Without `resource` the plugin issues an opaque
 *      token bound to nothing, which skips the claims step below.
 *   2. A person approves every connection. The plugin skips the approval page
 *      when an earlier approval covers the request. Client metadata is public
 *      and a loopback redirect belongs to whichever program holds the port,
 *      so a skipped page would hand a code to any program on the person's
 *      computer. `prompt=none` asks for exactly that, so it is refused.
 */
export function approvalRules() {
  return {
    id: "oauth-approval-rules",
    hooks: {
      before: [
        {
          matcher: (ctx) => ctx.path === "/oauth2/authorize",
          handler: createAuthMiddleware(async (ctx) => {
            if (!ctx.request) return;
            const field = ctx.method === "POST" ? "body" : "query";
            const params = (ctx[field] ?? {}) as Record<string, unknown>;
            if (!params.resource) {
              throw new APIError("BAD_REQUEST", {
                error: "invalid_target",
                error_description: "resource is required",
              });
            }
            const prompt = String(params.prompt ?? "")
              .split(" ")
              .filter(Boolean);
            if (prompt.includes("none")) {
              throw new APIError("BAD_REQUEST", {
                error: "interaction_required",
                error_description: "prompt=none is not supported",
              });
            }
            return {
              context: {
                [field]: { ...params, prompt: [...new Set([...prompt, "consent"])].join(" ") },
              },
            };
          }),
        },
      ],
    },
  } satisfies BetterAuthPlugin;
}

type ProviderEnv = Pick<
  ServerEnv,
  "NODE_ENV" | "BETTER_AUTH_URL" | "OAUTH_PROVIDER_RESOURCES" | "OAUTH_PROVIDER_CLIENT_HOSTS"
>;

/**
 * The plugins, always registered so the generated schema snapshot and the
 * endpoint list do not depend on the environment (the rule `rateLimit.storage`
 * follows in `auth.ts`). `closedOAuthProviderPaths` is what switches them off.
 */
export function oauthProviderPlugins(env: ProviderEnv) {
  // `env.ts` has already refused a value that does not parse.
  const parsedResources = parseOAuthProviderResources(env.OAUTH_PROVIDER_RESOURCES, {
    production: env.NODE_ENV === "production",
  });
  const resources = parsedResources.ok ? parsedResources.value : [];
  const parsedHosts = parseOAuthProviderClientHosts(env.OAUTH_PROVIDER_CLIENT_HOSTS);
  const clientHosts = parsedHosts.ok ? parsedHosts.value : [];

  return [
    approvalRules(),
    jwt({
      // The plugin would otherwise put a signed token on every `/get-session`
      // answer.
      disableSettingJwtHeader: true,
      jwt: { issuer: oauthProviderIssuer(env.BETTER_AUTH_URL) },
    }),
    oauthProvider({
      loginPage: CONNECT_PATH,
      consentPage: CONNECT_APPROVE_PATH,
      scopes: oauthProviderScopes(resources),
      grantTypes: ["authorization_code", "refresh_token"],
      // The environment is the only source of services: a row changed by hand
      // goes back at the next start.
      resources: resources.map(({ resource, name, scopes }) => ({
        identifier: resource,
        name,
        allowedScopes: ["offline_access", ...Object.keys(scopes)],
        disabled: false,
      })),
      resourceSeedMode: "overwrite",
      // Every accepted client may ask for every service; the person decides.
      enforcePerClientResources: false,
      allowDynamicClientRegistration: false,
      accessTokenExpiresIn: OAUTH_ACCESS_TOKEN_SECONDS,
      refreshTokenExpiresIn: OAUTH_REFRESH_TOKEN_SECONDS,
      // Claude and ChatGPT call these from a few shared addresses, for all
      // their users together, so the plugin's 20 a minute per address would
      // refuse real people. Codes and refresh tokens are not guessable.
      rateLimit: { token: { window: 60, max: 600 }, revoke: { window: 60, max: 600 } },
      // Runs on every grant, before a refresh token is written or replaced.
      customTokenResponseFields: async ({ user }) => {
        const { mayIssueTokensFor } = await import("@/lib/oauth-provider/account-check.server");
        if (!user || !(await mayIssueTokensFor(user.id))) {
          throw invalidGrant("the account is not active");
        }
        return {};
      },
      extensions: [
        {
          claims: {
            // Adds no claim. The approval is what authorizes a token, so it is
            // read on every issue: a refresh in flight while the person
            // disconnects the app cannot leave a live token behind it.
            // So are the environment's lists, which the stored rows outlive: a
            // service or an app host taken out stops at the next issue.
            accessToken: async ({ ctx, client, user, resources: requested = [] }) => {
              const served =
                client &&
                isAllowedClientIdUrl(client.clientId, clientHosts) &&
                requested.length > 0 &&
                requested.every((value) => resources.some((r) => r.resource === value));
              if (!served) throw invalidGrant("the app or service is no longer available");
              const approval = user
                ? await ctx.context.adapter.findOne({
                    model: "oauthConsent",
                    where: [
                      { field: "clientId", value: client.clientId },
                      { field: "userId", value: user.id },
                    ],
                  })
                : null;
              if (!approval) throw invalidGrant("the app is no longer approved");
              return {};
            },
          },
        },
      ],
    }),
    cimd({
      // Connects only to public addresses, resolves the name once and follows
      // no redirect, so a client_id cannot reach the internal network.
      fetchClientMetadataResource,
      metadataProfile: "mcp-2026-07-28",
      isMetadataDocumentUrlAllowed: (clientId) => isAllowedClientIdUrl(clientId, clientHosts),
    }),
  ] as const;
}
