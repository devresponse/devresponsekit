import { decodeJwt } from "jose";
import { expect, test, type APIRequestContext, type Browser, type Page } from "@playwright/test";
import { ADMIN_API_HEADERS, signInAsSeedAdmin } from "./helpers/admin-auth";
import { createOrganization, uniqueSuffix } from "./helpers/authz-fixtures";
import { readOutboxDeliveryLink } from "./helpers/outbox-db";

/**
 * E2E — a sign-up or sign-in that an application started ends at that
 * application, on the page it named.
 *
 * Each test registers a throwaway organization with its own sign-up policy and
 * an application under it, then walks a new person through the real forms and
 * the emailed link. The application's host is never reached: the handoff is
 * read off the launch endpoint's `Location`.
 *
 * The organizations stay behind: each holds the accounts these tests create.
 */
const PASSWORD = "E2e-AppReturn-123!";

interface AppFixture {
  slug: string;
  appId: string;
  origin: string;
}

async function createApp(
  api: APIRequestContext,
  slug: string,
  signupApprovalMode: "auto_active" | "admin_approval",
): Promise<AppFixture> {
  const org = await createOrganization(api, slug);
  const policy = await api.patch(`/api/administrator/organizations/${org.id}/auth-settings`, {
    headers: ADMIN_API_HEADERS,
    data: {
      requireEmailVerification: true,
      signupApprovalMode,
      allowedAuthMethods: null,
      autoApproveEmailDomains: null,
    },
  });
  expect(policy.ok(), await policy.text()).toBe(true);
  const appId = `${slug}.site`;
  const origin = `https://${slug}.devresponse.com`;
  const app = await api.post("/api/administrator/enterprise-apps", {
    headers: ADMIN_API_HEADERS,
    data: {
      id: appId,
      organization_id: org.id,
      label: `E2E ${slug}`,
      origin,
      subdomain: slug,
      sso_audience: `devresponse-app:${appId}`,
      status: "available",
    },
  });
  expect(app.status(), await app.text()).toBe(201);
  return { slug, appId, origin };
}

/** Fills the sign-up form on the open page and waits for "check your inbox". */
async function submitSignUp(page: Page, email: string): Promise<void> {
  await page.waitForLoadState("networkidle");
  await page.getByLabel(/^name/i).fill("E2E App Return");
  await page.getByLabel(/email/i).fill(email);
  await page.getByLabel(/password/i).fill(PASSWORD);
  await page.getByRole("button", { name: /^create account$/i }).click();
  await page.waitForURL((url) => url.pathname === "/en/verify-email", { timeout: 15_000 });
}

/** Follows the emailed link, then signs in from the "email verified" page. */
async function verifyAndSignIn(page: Page, email: string): Promise<void> {
  let link: string | undefined;
  await expect
    .poll(
      async () => {
        link = await readOutboxDeliveryLink({
          to: email,
          templateKey: "email_verification",
          pattern: /https?:\/\/[^\s"<]+\/verify-email\?[^\s"<]+/,
        });
        return Boolean(link);
      },
      { timeout: 15_000 },
    )
    .toBe(true);
  const url = new URL(link!.replace(/&amp;/g, "&"));
  await page.goto(url.pathname + url.search);
  await page.waitForURL((u) => u.pathname === "/en/verify-email/confirmed");
  await page.getByRole("link", { name: /proceed to sign in/i }).click();
  await page.waitForURL((u) => u.pathname === "/en/sign-in");
  await page.waitForLoadState("networkidle");
  await page.getByLabel(/email/i).fill(email);
  await page.getByLabel(/^password/i).fill(PASSWORD);
  await page.getByRole("button", { name: /^sign in$/i }).click();
}

/** The application's consume URL the signed-in browser is sent to. */
async function watchForHandoff(browser: Browser, origin: string) {
  const context = await browser.newContext();
  const page = await context.newPage();
  const handoff = new Promise<URL>((resolve) => {
    // `request` fires for each hop of a redirect chain, before the DNS lookup
    // for the application's (unreachable) host fails.
    page.on("request", (request) => {
      if (request.url().startsWith(`${origin}/`)) resolve(new URL(request.url()));
    });
  });
  return { context, page, handoff };
}

test("sign-up started with an application's own URL ends on that page of the application", async ({
  page,
  browser,
}, testInfo) => {
  await signInAsSeedAdmin(page);
  const app = await createApp(
    page.request,
    `e2e-return-${uniqueSuffix(testInfo)}`.replace("chromium", "c").replace("mobile", "m"),
    "auto_active",
  );
  const { context, page: visitor, handoff } = await watchForHandoff(browser, app.origin);
  try {
    const landing = `${app.origin}/offers?from=sign-up&tag=a%26b`;
    await visitor.goto(`/en/sign-up?returnTo=${encodeURIComponent(landing)}`);
    // The application's organization scopes the sign-up without being named.
    await expect(visitor.getByText(`Create your account for E2E ${app.slug}`)).toBeVisible();

    const email = `${app.slug}@devresponse.local`;
    await submitSignUp(visitor, email);
    // This organization lets people in as soon as their address is confirmed.
    await expect(visitor.getByText(/verification link/i)).toBeVisible();
    await expect(visitor.getByText(/administrator/i)).toHaveCount(0);

    await verifyAndSignIn(visitor, email);
    const consume = await handoff;
    expect(consume.pathname).toBe("/api/sso/consume");
    expect(decodeJwt(consume.searchParams.get("token")!)).toMatchObject({
      email,
      targetApplicationId: app.appId,
      returnTo: "/offers?from=sign-up&tag=a%26b",
    });
  } finally {
    await context.close();
  }
});

test("a visitor sent to sign in can create an account instead and still reach the application", async ({
  page,
  browser,
}, testInfo) => {
  await signInAsSeedAdmin(page);
  const app = await createApp(
    page.request,
    `e2e-launch-${uniqueSuffix(testInfo)}`.replace("chromium", "c").replace("mobile", "m"),
    "auto_active",
  );
  const { context, page: visitor, handoff } = await watchForHandoff(browser, app.origin);
  try {
    await visitor.goto(`/api/sso/launch?applicationId=${app.appId}&locale=en&returnTo=%2Fwelcome`);
    await visitor.waitForURL((url) => url.pathname === "/en/sign-in");
    await visitor.getByRole("link", { name: /^create account$/i }).click();
    await visitor.waitForURL((url) => url.pathname === "/en/sign-up");

    const email = `${app.slug}@devresponse.local`;
    await submitSignUp(visitor, email);
    await verifyAndSignIn(visitor, email);
    expect(decodeJwt((await handoff).searchParams.get("token")!)).toMatchObject({
      targetApplicationId: app.appId,
      returnTo: "/welcome",
    });
  } finally {
    await context.close();
  }
});

test("where an administrator approves accounts, the pages say so and the application waits", async ({
  page,
  browser,
}, testInfo) => {
  await signInAsSeedAdmin(page);
  const app = await createApp(
    page.request,
    `e2e-review-${uniqueSuffix(testInfo)}`.replace("chromium", "c").replace("mobile", "m"),
    "admin_approval",
  );
  const context = await browser.newContext();
  const visitor = await context.newPage();
  try {
    await visitor.goto(`/en/sign-up?returnTo=${encodeURIComponent(`${app.origin}/`)}`);
    const email = `${app.slug}@devresponse.local`;
    await submitSignUp(visitor, email);
    await expect(visitor.getByText(/an administrator will review your access/i)).toBeVisible();
    await verifyAndSignIn(visitor, email);
    // Not the launch endpoint's raw JSON refusal.
    await visitor.waitForURL((url) => url.pathname === "/en/pending-approval", { timeout: 15_000 });
  } finally {
    await context.close();
  }
});

test("a return address outside the registered applications is ignored", async ({ browser }) => {
  const context = await browser.newContext();
  const visitor = await context.newPage();
  try {
    await visitor.goto(`/en/sign-up?returnTo=${encodeURIComponent("https://evil.example/x")}`);
    await expect(visitor.getByRole("link", { name: /already have an account/i })).toHaveAttribute(
      "href",
      "/en/sign-in",
    );
  } finally {
    await context.close();
  }
});
