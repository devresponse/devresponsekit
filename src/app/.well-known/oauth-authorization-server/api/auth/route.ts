import { auth } from "@/lib/auth";
import { getServerEnv } from "@/lib/env";
import { publishedProviderMetadata } from "@/lib/oauth-provider/metadata";

export const dynamic = "force-dynamic";

/**
 * GET /.well-known/oauth-authorization-server/api/auth (RFC 8414 §3.1): the
 * authorization server where a person approves an app (ADR-0004). Its issuer is
 * `<BETTER_AUTH_URL>/api/auth`, hence this path.
 *
 * Not the document one level up: that one describes the machine API's token
 * endpoint, for service accounts, under the issuer `<BETTER_AUTH_URL>`.
 *
 * Public, and dark unless OAUTH_PROVIDER_ENABLED.
 */
export async function GET(): Promise<Response> {
  if (!getServerEnv().OAUTH_PROVIDER_ENABLED) return new Response("Not Found", { status: 404 });
  const vendor = await auth.api.getOAuthServerConfig();
  return Response.json(publishedProviderMetadata({ ...vendor }), {
    headers: { "cache-control": "public, max-age=300" },
  });
}
