import { notFound, redirect } from "next/navigation";
import { defaultLocale, isSupportedLocale } from "@/config/i18n-config";
import { requireSecureSession } from "@/lib/auth-guard";
import { getServerEnv } from "@/lib/env";
import {
  buildAuthorizePath,
  buildConnectReturnPath,
  type PageSearchParams,
} from "@/lib/oauth-provider/connect-return";

export const dynamic = "force-dynamic";

/**
 * Where the OAuth provider sends a visitor who must sign in before they can
 * approve an app (ADR-0004, the plugin's `loginPage`).
 *
 * It renders nothing. Signed out, it goes to sign-in and comes back here;
 * signed in, it starts the app's request again. Like `sso/launch`, it must
 * never gain a `loading.tsx`: streaming turns a server redirect into a client
 * one. The approval page makes the account checks again.
 */
export default async function ConnectPage({
  params,
  searchParams,
}: {
  params: Promise<{ locale: string }>;
  searchParams: Promise<PageSearchParams>;
}) {
  if (!getServerEnv().OAUTH_PROVIDER_ENABLED) notFound();
  const { locale: rawLocale } = await params;
  const locale = isSupportedLocale(rawLocale) ? rawLocale : defaultLocale;
  const query = await searchParams;
  const returnPath = buildConnectReturnPath(locale, query);
  const authorizePath = buildAuthorizePath(query);
  if (!returnPath || !authorizePath) notFound();

  await requireSecureSession(locale, returnPath);
  redirect(authorizePath);
}
