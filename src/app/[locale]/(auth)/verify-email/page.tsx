import { VerifyEmailPanel } from "@/components/auth/verify-email-panel";
import { isSupportedLocale } from "@/config/i18n-config";
import { decideInitialStatus, resolveSignupPolicy } from "@/lib/auth-policy.server";
import { explicitReturnTo, getSafeReturnToInLocale } from "@/lib/safe-return-to";

/**
 * Verify-email landing page.
 *
 * Reached immediately after an email/password sign-up (AUTH-4). Better Auth has
 * emailed a verification link; this "check your inbox" screen delegates to
 * `VerifyEmailPanel`, which — like the pending-approval panel — never invokes
 * the secure shell or secure menu APIs.
 *
 * `org` and `returnTo` arrive from the sign-up form. The organization's sign-up
 * policy decides whether the page announces an administrator's review. It is
 * read for the organization, never for a person: the page does not know which
 * address signed up, so it can say nothing about one. An address that routes to
 * another organization by its domain may therefore still have to wait, which is
 * why the "no review" text promises a sign-in and not access.
 */
export default async function VerifyEmailPage({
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

  const signUp = { provider: "email", email: "", emailVerified: true } as const;
  const policy = await resolveSignupPolicy(signUp, { organizationHint: org });
  const needsApproval = decideInitialStatus(policy, signUp).status !== "active";

  return (
    <main className="mx-auto flex min-h-[60vh] max-w-md items-center p-8">
      <VerifyEmailPanel
        locale={safeLocale}
        needsApproval={needsApproval}
        org={org}
        returnTo={returnTo}
      />
    </main>
  );
}
