import { EmailVerifiedPanel } from "@/components/auth/email-verified-panel";
import { isSupportedLocale } from "@/config/i18n-config";
import { explicitReturnTo, getSafeReturnToInLocale } from "@/lib/safe-return-to";

/**
 * Email-verified confirmation page.
 *
 * Where the email-verification link lands now that
 * `autoSignInAfterVerification` is off (auth.ts): the address is confirmed but
 * no session was created, so this public screen confirms success and offers an
 * explicit "proceed to login" step. Delegates to `EmailVerifiedPanel`, which —
 * like the other pre-auth panels — never invokes the secure shell.
 *
 * `org` and `returnTo` come through the emailed link from the sign-up form and
 * go on to the sign-in page, so the first sign-in ends where the person was
 * going when they signed up.
 */
export default async function VerifyEmailConfirmedPage({
  params,
  searchParams,
}: {
  params: Promise<{ locale: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { locale } = await params;
  const sp = await searchParams;
  const safeLocale = isSupportedLocale(locale) ? locale : "en";
  const org = typeof sp.org === "string" && sp.org ? sp.org : undefined;
  const rawReturn = typeof sp.returnTo === "string" ? sp.returnTo : null;
  const returnTo = explicitReturnTo(getSafeReturnToInLocale(rawReturn, safeLocale), safeLocale);
  return (
    <main className="mx-auto flex min-h-[60vh] max-w-md items-center p-8">
      <EmailVerifiedPanel locale={safeLocale} org={org} returnTo={returnTo} />
    </main>
  );
}
