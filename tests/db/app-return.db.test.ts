import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { db, pgPool } from "@/db/database";
import { appReturnRedirectQuery, findReturnApplication } from "@/lib/app-return.server";

/**
 * DB-BACKED tests for an application starting a sign-in or sign-up with its own
 * URL as `returnTo`. The registered origin is what separates this from an open
 * redirect, so the lookup runs against a real table.
 *
 * Driven by `pnpm test:db`. Fixtures use a `dbtest-appreturn` prefix and
 * self-clean.
 */
const PREFIX = "dbtest-appreturn-";
const ORIGIN = `https://${PREFIX}shop.example.com`;

async function cleanup(): Promise<void> {
  await db.deleteFrom("app_enterprise_applications").where("id", "like", `${PREFIX}%`).execute();
  await db.deleteFrom("app_organizations").where("slug", "like", `${PREFIX}%`).execute();
}

async function newApp(
  options: { origin?: string; status?: string; orgStatus?: string | null } = {},
): Promise<void> {
  const { origin = ORIGIN, status = "available", orgStatus = "active" } = options;
  const org = orgStatus
    ? await db
        .insertInto("app_organizations")
        .values({ slug: `${PREFIX}org`, name: "DBTest", status: orgStatus })
        .returning("id")
        .executeTakeFirstOrThrow()
    : null;
  await db
    .insertInto("app_enterprise_applications")
    .values({
      id: `${PREFIX}shop`,
      organization_id: org?.id ?? null,
      label: "DBTest shop",
      origin,
      subdomain: "shop",
      sso_audience: `devresponse-app:${PREFIX}shop`,
      status,
    })
    .execute();
}

async function parsed(
  params: Record<string, string | string[] | undefined>,
  options?: { scoped?: boolean },
): Promise<Record<string, string> | null> {
  const query = await appReturnRedirectQuery(params, "fr", options);
  return query === null ? null : Object.fromEntries(new URLSearchParams(query));
}

const launch = (path: string) =>
  `/fr/sso/launch?${new URLSearchParams({ applicationId: `${PREFIX}shop`, locale: "fr", returnTo: path })}`;

beforeEach(cleanup);

afterAll(async () => {
  await cleanup();
  await pgPool.end();
});

describe("appReturnRedirectQuery (DB-backed)", () => {
  it("turns a registered application's URL into its launch path and scopes the page", async () => {
    await newApp();
    expect(await parsed({ returnTo: `${ORIGIN}/offers/42?a=1&b=2#top`, plan: "pro" })).toEqual({
      returnTo: launch("/offers/42?a=1&b=2#top"),
      plan: "pro",
      org: `${PREFIX}org`,
    });
  });

  it("matches an origin registered with a trailing slash", async () => {
    await newApp({ origin: `${ORIGIN}/` });
    expect((await parsed({ returnTo: ORIGIN }))?.returnTo).toBe(launch("/"));
  });

  it("keeps an organization or an invitation the request already names", async () => {
    await newApp();
    expect((await parsed({ returnTo: ORIGIN, org: "other" }))?.org).toBe("other");
    expect(await parsed({ returnTo: ORIGIN, invite: "tok" })).not.toHaveProperty("org");
    expect(await parsed({ returnTo: ORIGIN }, { scoped: true })).not.toHaveProperty("org");
  });

  it("names no organization for a platform-wide app or an inactive one", async () => {
    await newApp({ orgStatus: null });
    expect(await parsed({ returnTo: ORIGIN })).toEqual({ returnTo: launch("/") });
    await cleanup();
    await newApp({ orgStatus: "suspended" });
    expect(await parsed({ returnTo: ORIGIN })).toEqual({ returnTo: launch("/") });
  });

  it.each([
    `http://${PREFIX}shop.example.com/`,
    `${ORIGIN}:8443/`,
    `${ORIGIN}.evil.example/`,
    `${ORIGIN}@evil.example/`,
    `https://user@${PREFIX}shop.example.com/`,
    "https://evil.example/",
    "https://",
    "javascript:alert(1)",
    "//evil.example/",
    "/fr/app/dashboard",
  ])("leaves %s to the sanitizer", async (returnTo) => {
    await newApp();
    expect(await parsed({ returnTo })).toBeNull();
  });

  it("ignores a disabled application", async () => {
    await newApp({ status: "disabled" });
    expect(await parsed({ returnTo: ORIGIN })).toBeNull();
    expect(await findReturnApplication({ id: `${PREFIX}shop` })).toBeNull();
  });
});
