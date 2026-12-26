import { defaultLocale, isSupportedLocale } from "@/config/i18n-config";

/**
 * Builders for the signed-out half of connecting an app (ADR-0004).
 *
 * The provider sends a visitor with no session to `/{locale}/connect` with the
 * whole authorization request in the query. That page signs them in and then
 * starts the same request again. The return target has to be a page for the
 * reason `@/lib/sso-launch-return` gives: `getSafeReturnTo` refuses `/api/`.
 *
 * Both builders rebuild their output from a literal path and the parameters
 * named here. The rest is dropped on purpose: `sig`, `exp` and `ba_iat` sign
 * the old request, and `prompt` or `max_age` would ask for a fresh sign-in
 * again and loop. Nothing is trusted: the authorization endpoint validates the
 * restarted request from the beginning.
 */
const REQUEST_PARAMS = [
  "response_type",
  "client_id",
  "redirect_uri",
  "scope",
  "state",
  "code_challenge",
  "code_challenge_method",
  "nonce",
] as const;

export type PageSearchParams = Record<string, string | string[] | undefined>;

function requestQuery(params: PageSearchParams): URLSearchParams | null {
  const query = new URLSearchParams();
  for (const name of REQUEST_PARAMS) {
    const value = params[name];
    // Only `resource` may repeat (RFC 6749 §3.1, RFC 8707 §2).
    if (Array.isArray(value)) return null;
    if (value) query.set(name, value);
  }
  const resources = params.resource;
  for (const value of Array.isArray(resources) ? resources : [resources]) {
    if (value) query.append("resource", value);
  }
  return query.has("client_id") && query.has("redirect_uri") ? query : null;
}

/** The page to come back to after sign-in, or `null` for a request that names no app. */
export function buildConnectReturnPath(locale: string, params: PageSearchParams): string | null {
  const query = requestQuery(params);
  if (!query) return null;
  return `/${isSupportedLocale(locale) ? locale : defaultLocale}/connect?${query}`;
}

/** The authorization endpoint with the original request, or `null`. */
export function buildAuthorizePath(params: PageSearchParams): string | null {
  const query = requestQuery(params);
  return query ? `/api/auth/oauth2/authorize?${query}` : null;
}
