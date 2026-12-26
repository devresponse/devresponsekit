import { notFound } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { LocaleLink } from "@/components/i18n/locale-link";
import { defaultLocale, isSupportedLocale } from "@/config/i18n-config";
import { requireSecureSession } from "@/lib/auth-guard";
import { getServerEnv } from "@/lib/env";
import { describeApprovalRequest } from "@/lib/oauth-provider/approval.server";
import { buildConnectReturnPath, type PageSearchParams } from "@/lib/oauth-provider/connect-return";
import { ApprovalForm } from "./_approval-form";

export const dynamic = "force-dynamic";

/**
 * The approval page (ADR-0004, the OAuth provider's `consentPage`): which app
 * is asking, who vouches for it, what it will be able to do, as whom, and
 * where the answer goes.
 *
 * The app chooses its own name, so the host that serves its metadata document
 * is always shown beside it. A program on the person's own computer has no
 * host behind it, so that case carries a warning.
 */
export default async function ApprovePage({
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
  const t = await getTranslations({ locale, namespace: "auth.connect" });

  const { session } = await requireSecureSession(
    locale,
    buildConnectReturnPath(locale, query) ?? `/${locale}/app/dashboard`,
  );
  const request = await describeApprovalRequest(query);

  if (!request) {
    return (
      <main className="mx-auto flex min-h-[60vh] max-w-md flex-col items-center justify-center gap-4 p-8 text-center">
        <h1 className="text-lg font-semibold">{t("invalidTitle")}</h1>
        <p className="text-muted-foreground text-sm">{t("invalidBody")}</p>
        <LocaleLink
          href="/app/dashboard"
          className="text-sm underline-offset-4 hover:underline"
          locale={locale}
        >
          {t("backToApp")}
        </LocaleLink>
      </main>
    );
  }

  const app = request.appName;
  return (
    <main className="mx-auto flex min-h-[60vh] max-w-md flex-col justify-center gap-6 p-8">
      <div className="space-y-1">
        <h1 className="text-lg font-semibold break-words">{t("title", { app })}</h1>
        <p className="text-muted-foreground text-sm break-words">
          {t("signedInAs", { email: session.user.email })}
        </p>
      </div>

      {request.services.map((service) => (
        <section key={service.name} className="space-y-2 text-sm">
          <h2 className="font-medium break-words">{t("allows", { app, service: service.name })}</h2>
          <ul className="list-disc space-y-1 pl-5">
            {service.permissions.map((permission) => (
              <li key={permission}>{permission}</li>
            ))}
            {request.staysConnected ? <li>{t("staysConnected")}</li> : null}
          </ul>
        </section>
      ))}

      <dl className="space-y-2 rounded-md border p-4 text-sm">
        <div>
          <dt className="text-muted-foreground">{t("appHost")}</dt>
          <dd className="font-medium break-all">{request.appHost}</dd>
        </div>
        <div>
          <dt className="text-muted-foreground">{t("returnsTo")}</dt>
          <dd className="font-medium break-all">{request.returnsTo}</dd>
        </div>
      </dl>

      {request.returnsToThisComputer ? (
        <p role="note" className="rounded-md border p-4 text-sm font-medium">
          {t("thisComputer")}
        </p>
      ) : null}

      <ApprovalForm />
      <p className="text-muted-foreground text-xs">{t("manage")}</p>
    </main>
  );
}
