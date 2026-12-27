import "server-only";
import { db } from "@/db/database";
import { isSupportedLocale } from "@/config/i18n-config";
import { buildSsoLaunchReturnPath } from "@/lib/sso-launch-return";

/** A registered application a sign-in or sign-up can end at. */
export interface ReturnApplication {
  id: string;
  /** Slug of the ACTIVE organization that owns it; null for a platform-wide app. */
  organizationSlug: string | null;
}

/**
 * Looks up an available application by its id or its registered origin.
 *
 * Two applications may share an origin (nothing in the catalog forbids it), so
 * the pick follows the catalog's own order.
 */
export async function findReturnApplication(
  by: { id: string } | { origin: string },
): Promise<ReturnApplication | null> {
  let query = db
    .selectFrom("app_enterprise_applications as a")
    .leftJoin("app_organizations as o", (join) =>
      join.onRef("o.id", "=", "a.organization_id").on("o.status", "=", "active"),
    )
    .select(["a.id", "o.slug as organizationSlug"])
    .where("a.status", "=", "available");
  // `isHttpsOrigin` lets an origin be registered with a trailing slash.
  query =
    "id" in by
      ? query.where("a.id", "=", by.id)
      : query.where("a.origin", "in", [by.origin, `${by.origin}/`]);
  const row = await query.orderBy("a.sort_order").orderBy("a.id").limit(1).executeTakeFirst();
  return row ?? null;
}

type PageSearchParams = Record<string, string | string[] | undefined>;

/**
 * Lets an application start a sign-in or a sign-up with its own URL:
 *
 *   /en/sign-up?returnTo=https://shop.example.com/offers/42
 *
 * `getSafeReturnTo` refuses every absolute URL, and that rule stays as it is.
 * This runs before it. When the URL's origin is a registered application, the
 * page redirects to itself with that URL replaced by the application's launch
 * path (`/en/sso/launch?applicationId=…&returnTo=/offers/42`), which the
 * sanitizer accepts and which ends in a normal SSO handoff, with every check of
 * `/api/sso/launch`. Nobody is ever sent to a host that an administrator did
 * not register. Any other absolute URL yields `null`, and the sanitizer then
 * turns it into the dashboard as before.
 *
 * The application's organization is added as `org` unless the request already
 * chose one (`org`, an invitation, or `scoped`, the `/sign-in/<org>` page): a
 * new account placed elsewhere could not open the application it came from. A
 * redirect rather than a prop, because the proxy reads `org` off the URL to
 * carry it through a social sign-up.
 *
 * @returns the query string to redirect to, without `?`, or `null`.
 */
export async function appReturnRedirectQuery(
  searchParams: PageSearchParams,
  locale: string,
  options: { scoped?: boolean } = {},
): Promise<string | null> {
  const raw = searchParams.returnTo;
  if (typeof raw !== "string" || !/^https?:\/\//i.test(raw) || !isSupportedLocale(locale)) {
    return null;
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  // `https://shop.example.com@evil.example/` names evil.example; such a URL is
  // only ever written to mislead.
  if (url.username || url.password) return null;

  const app = await findReturnApplication({ origin: url.origin });
  if (!app) return null;
  const launchPath = buildSsoLaunchReturnPath(
    app.id,
    locale,
    `${url.pathname}${url.search}${url.hash}`,
  );
  if (!launchPath) return null;

  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(searchParams)) {
    if (typeof value === "string") query.set(key, value);
  }
  query.set("returnTo", launchPath);
  if (app.organizationSlug && !options.scoped && !query.get("org") && !query.get("invite")) {
    query.set("org", app.organizationSlug);
  }
  return query.toString();
}
