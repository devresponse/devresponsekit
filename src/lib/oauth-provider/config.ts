import { z } from "zod";
import { isLoopbackHost, splitEnvList } from "@/lib/env-validators";

/**
 * Configuration of the OAuth provider that lets a person approve an outside
 * app (Claude, ChatGPT, another website) to act for them.
 *
 * Pure: `src/lib/env.ts` calls it while parsing the environment, and that
 * module is imported by scripts and by the build.
 */

/** Scope names the provider or OpenID Connect owns: a service cannot define them. */
const RESERVED_SCOPES: ReadonlySet<string> = new Set([
  "openid",
  "profile",
  "email",
  "address",
  "phone",
  "offline_access",
]);

/** `notes.write`, `calendar:read`: what RFC 6749 allows in a scope, kept to a readable subset. */
const SCOPE_NAME = /^[a-z][a-z0-9._:-]{0,63}$/;

/** A plain host name: at least two labels, no scheme, port, path or wildcard. */
const HOST_NAME =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9]$/;

/**
 * A service an approved app may call: one OAuth resource server (RFC 8707),
 * with the scopes it understands. `resource` is stamped into every token as
 * `aud` and compared character for character, so it is the exact URL the
 * client connects to.
 */
export interface OAuthProviderResource {
  resource: string;
  /** Shown on the approval page. */
  name: string;
  /** Scope name to the sentence shown on the approval page. */
  scopes: Record<string, string>;
}

/** Hosts whose client metadata documents are accepted unless the operator says otherwise. */
export const DEFAULT_OAUTH_PROVIDER_CLIENT_HOSTS: readonly string[] = ["claude.ai", "chatgpt.com"];

const resourceSchema = z.strictObject({
  resource: z.string().min(1).max(2000),
  name: z.string().trim().min(1).max(80),
  scopes: z.record(z.string(), z.string().trim().min(1).max(200)),
});

export type ConfigResult<T> = { ok: true; value: T } | { ok: false; problems: string[] };

function resourceUrlProblem(value: string, production: boolean): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return "must be an absolute URL such as https://mcp.example.com/mcp";
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return "must use https:";
  if (url.username || url.password) return "must not carry credentials";
  if (value.includes("#")) return "must not carry a fragment";
  if (url.href !== value && url.href !== `${value}/`) {
    return `is compared as an exact string, so write it in its canonical form (${url.href})`;
  }
  if (production && url.protocol === "http:" && !isLoopbackHost(url.hostname)) {
    return "must use https: in production";
  }
  return null;
}

/**
 * Parses `OAUTH_PROVIDER_RESOURCES`. Problems name an entry by its position
 * and never echo a value, like the other list variables in `env.ts`.
 */
export function parseOAuthProviderResources(
  raw: string | undefined,
  options: { production: boolean },
): ConfigResult<OAuthProviderResource[]> {
  if (!raw?.trim()) return { ok: true, value: [] };
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return { ok: false, problems: ["must be a JSON array"] };
  }
  if (!Array.isArray(json)) return { ok: false, problems: ["must be a JSON array"] };

  const problems: string[] = [];
  const resources: OAuthProviderResource[] = [];
  const seen = new Set<string>();
  json.forEach((entry: unknown, index) => {
    const at = `entry ${index + 1}`;
    const parsed = resourceSchema.safeParse(entry);
    if (!parsed.success) {
      problems.push(
        `${at} must be {"resource": URL, "name": text, "scopes": {name: description}} (check ${[
          ...new Set(parsed.error.issues.map((issue) => String(issue.path[0] ?? "its keys"))),
        ].join(", ")})`,
      );
      return;
    }
    const { resource, scopes } = parsed.data;
    const urlProblem = resourceUrlProblem(resource, options.production);
    if (urlProblem) problems.push(`${at} resource ${urlProblem}`);
    if (seen.has(resource)) problems.push(`${at} repeats a resource`);
    seen.add(resource);
    const names = Object.keys(scopes);
    if (names.length === 0) problems.push(`${at} needs at least one scope`);
    for (const name of names) {
      if (RESERVED_SCOPES.has(name)) problems.push(`${at} must not define a reserved scope`);
      else if (!SCOPE_NAME.test(name)) problems.push(`${at} has an invalid scope name`);
    }
    resources.push(parsed.data);
  });
  return problems.length > 0 ? { ok: false, problems } : { ok: true, value: resources };
}

/** Parses `OAUTH_PROVIDER_CLIENT_HOSTS`; blank means the default. */
export function parseOAuthProviderClientHosts(raw: string | undefined): ConfigResult<string[]> {
  const entries = splitEnvList(raw).map((entry) => entry.toLowerCase());
  if (entries.length === 0) return { ok: true, value: [...DEFAULT_OAUTH_PROVIDER_CLIENT_HOSTS] };
  const problems = entries.flatMap((entry, index) =>
    HOST_NAME.test(entry)
      ? []
      : [`entry ${index + 1} must be a plain host name (no scheme, port, path or wildcard)`],
  );
  return problems.length > 0 ? { ok: false, problems } : { ok: true, value: [...new Set(entries)] };
}

/**
 * Whether a `client_id` URL is on an allowed host. Exact host names over
 * https on the default port: `evil.claude.ai.example` and `claude.ai:8443`
 * are other parties.
 */
export function isAllowedClientIdUrl(clientId: string, hosts: readonly string[]): boolean {
  let url: URL;
  try {
    url = new URL(clientId);
  } catch {
    return false;
  }
  return url.protocol === "https:" && url.port === "" && hosts.includes(url.hostname);
}

/** Every scope the provider can grant: the services' own, plus refresh tokens. */
export function oauthProviderScopes(resources: readonly OAuthProviderResource[]): string[] {
  return ["offline_access", ...new Set(resources.flatMap((r) => Object.keys(r.scopes)))];
}
