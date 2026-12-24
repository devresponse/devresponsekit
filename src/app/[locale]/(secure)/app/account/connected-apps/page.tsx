import { notFound } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { isSupportedLocale, type SupportedLocale } from "@/config/i18n-config";
import { requireSecureSession } from "@/lib/auth-guard";
import { getServerEnv } from "@/lib/env";
import { configuredResources, listConnectedApps } from "@/lib/oauth-provider/connected-apps.server";
import { ConnectedAppsPanel } from "./_connected-apps-panel";

export const dynamic = "force-dynamic";

/**
 * /[locale]/app/account/connected-apps (ADR-0004)
 *
 * The outside apps the person approved to act for them, and the way to end
 * each one. Present only while OAUTH_PROVIDER_ENABLED is on.
 */
export default async function AccountConnectedAppsPage({
  params,
}: {
  params: Promise<{ locale: string }>;
}) {
  if (!getServerEnv().OAUTH_PROVIDER_ENABLED) notFound();
  const { locale: rawLocale } = await params;
  const locale: SupportedLocale = isSupportedLocale(rawLocale) ? rawLocale : "en";
  const { session } = await requireSecureSession(locale, `/${locale}/app/account/connected-apps`);

  const services = configuredResources();
  const apps = (await listConnectedApps(session.user.id)).map((app) => {
    // A service taken out of the configuration leaves nothing to describe; the
    // approval still shows, so it can still be ended.
    const used = services.filter((service) => app.resources.includes(service.resource));
    return {
      id: app.id,
      name: app.name,
      host: app.host,
      approvedAt: app.approvedAt.toISOString(),
      services: used.map((service) => service.name),
      permissions: used.flatMap((service) =>
        app.scopes.flatMap((scope) => service.scopes[scope] ?? []),
      ),
    };
  });

  const t = await getTranslations({ locale, namespace: "account" });
  return (
    <section className="space-y-6 p-6">
      <div className="space-y-1">
        <h1 className="text-lg font-semibold">{t("sections.connectedApps.title")}</h1>
        <p className="text-muted-foreground text-sm">{t("sections.connectedApps.description")}</p>
      </div>
      <ConnectedAppsPanel apps={apps} />
    </section>
  );
}
