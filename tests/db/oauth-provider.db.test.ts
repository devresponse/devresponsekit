import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createLocalJWKSet, jwtVerify, type JSONWebKeySet } from "jose";
import { NextRequest } from "next/server";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * DB-BACKED proof of connecting an outside app with the owner's approval
 * (ADR-0004): the real Better Auth instance, the real approval and disconnect
 * routes and the real status change, against Postgres. The only stub is the
 * HTTPS fetch of the app's metadata document.
 *
 * It answers one question many ways: who can still get a token? An app holds a
 * refresh token for weeks, so every way of shutting it out (disconnect, block,
 * ban, password reset, the operator's configuration) is checked by using that
 * token afterwards.
 *
 * Driven by `pnpm test:db`. Fixtures use `__dbtest_oauthp_` and clean up.
 */
const { PREFIX, ORIGIN, SERVICE, OTHER_SERVICE, VOICE, OPERATOR_ORG, documents } = vi.hoisted(
  () => {
    const SERVICE = "https://notes.dbtest.example/mcp";
    const OTHER_SERVICE = "https://calendar.dbtest.example/mcp";
    const VOICE = "https://voice.dbtest.example";
    const crypto = process.getBuiltinModule("node:crypto");
    const OPERATOR_ORG = crypto.randomUUID();
    process.env.VOICE_PUBLIC_ORIGIN = VOICE;
    process.env.VOICE_OPERATOR_ORG_ID = OPERATOR_ORG;
    process.env.API_JWT_ENABLED = "1";
    process.env.API_JWT_PRIVATE_KEY = JSON.stringify(
      crypto.generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" }),
    );
    process.env.OAUTH_PROVIDER_ENABLED = "1";
    process.env.OAUTH_PROVIDER_CLIENT_HOSTS = "agent.dbtest.example";
    process.env.OAUTH_PROVIDER_RESOURCES = JSON.stringify([
      { resource: SERVICE, name: "Notes", scopes: { "notes.write": "Write notes" } },
      { resource: OTHER_SERVICE, name: "Calendar", scopes: { "calendar.read": "Read events" } },
      ...["voice", "operator"].map((path) => ({
        resource: `${VOICE}/mcp/${path}`,
        name: `Voice ${path}`,
        scopes: { "voice.read": "See", "voice.write": "Change" },
      })),
    ]);
    process.env.AUTH_RATE_LIMIT_DISABLED = "1";
    return {
      PREFIX: "__dbtest_oauthp_",
      ORIGIN: new URL(process.env.BETTER_AUTH_URL ?? "http://localhost:3000").origin,
      SERVICE,
      OTHER_SERVICE,
      VOICE,
      OPERATOR_ORG,
      documents: { fetched: [] as string[] },
    };
  },
);

/** The routes read the session through `next/headers`: here, those of the call. */
const requestHeaders = vi.hoisted(() => ({ current: new Headers() }));
vi.mock("next/headers", () => ({
  headers: () => Promise.resolve(requestHeaders.current),
  cookies: () => Promise.resolve({ get: () => undefined, set: () => undefined }),
}));

vi.mock("@better-auth/cimd/node", () => ({
  fetchClientMetadataResource: async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    documents.fetched.push(url);
    return Response.json({
      client_id: url,
      client_name: "Test Agent",
      client_uri: new URL(url).origin,
      redirect_uris: ["https://agent.dbtest.example/callback", "http://127.0.0.1/callback"],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    });
  },
}));

const { db, pgPool } = await import("@/db/database");
const { auth } = await import("@/lib/auth");
const { performAdminStatusChange } = await import("@/lib/admin-status.server");
const { revokeBearerCredentialsOf } = await import("@/lib/api-auth/credential-eviction.server");
const { listConnectedApps } = await import("@/lib/oauth-provider/connected-apps.server");
const { describeApprovalRequest } = await import("@/lib/oauth-provider/approval.server");
const { pruneOauthRefreshTokens } = await import("@/lib/retention.server");
const { buildUserDataExport } = await import("@/lib/user-data/export.server");
const { setSignupProvisioningSuppressed } = await import("@/lib/auth-signup-provisioning");
const decisionRoute = await import("@/app/api/account/connected-apps/route");
const disconnectRoute = await import("@/app/api/account/connected-apps/[id]/route");
const { createOauthClient } = await import("@/lib/api-auth/oauth-clients.server");
const tokenRoute = await import("@/app/api/v1/auth/token/route");
const metadataRoute = await import("@/app/.well-known/oauth-authorization-server/api/auth/route");

const CLIENT = `https://agent.dbtest.example/${PREFIX}client.json`;
const CALLBACK = "https://agent.dbtest.example/callback";
const PASSWORD = "db-test-only-password-1";

interface Person {
  authId: string;
  appId: string;
  email: string;
  cookie: string;
}

let organizationId: string;
let admin: Person;

async function newPerson(status = "active"): Promise<Person> {
  const email = `${PREFIX}${randomUUID()}@dbtest.local`;
  setSignupProvisioningSuppressed(true);
  const { user } = await auth.api
    .signUpEmail({ body: { email, password: PASSWORD, name: "Test Person" } })
    .finally(() => setSignupProvisioningSuppressed(false));
  await (await auth.$context).internalAdapter.updateUser(user.id, { emailVerified: true });
  const { id: appId } = await db
    .insertInto("app_users")
    .values({ better_auth_user_id: user.id, primary_email: email, status })
    .returning("id")
    .executeTakeFirstOrThrow();
  await db
    .insertInto("app_organization_memberships")
    .values({ app_user_id: appId, organization_id: organizationId, status: "active" })
    .execute();
  return { authId: user.id, appId, email, cookie: await signIn(email) };
}

/** The cookies a browser would hold: a cleared one (`name=`) is gone. */
function cookiesFrom(headers: Headers): string {
  const jar = new Map<string, string>();
  for (const raw of headers.getSetCookie()) {
    const pair = raw.split(";")[0] ?? "";
    const eq = pair.indexOf("=");
    if (pair.slice(eq + 1)) jar.set(pair.slice(0, eq), pair.slice(eq + 1));
    else jar.delete(pair.slice(0, eq));
  }
  return [...jar].map(([name, value]) => `${name}=${value}`).join("; ");
}

async function signIn(email: string): Promise<string> {
  const res = await auth.handler(
    new Request(`${ORIGIN}/api/auth/sign-in/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN },
      body: JSON.stringify({ email, password: PASSWORD }),
    }),
  );
  expect(res.status).toBe(200);
  return cookiesFrom(res.headers);
}

const verifier = randomBytes(32).toString("base64url");
const challenge = createHash("sha256").update(verifier).digest("base64url");

function authorizeParams(overrides: Record<string, string | null> = {}): URLSearchParams {
  const params = new URLSearchParams({
    response_type: "code",
    client_id: CLIENT,
    redirect_uri: CALLBACK,
    scope: "notes.write offline_access",
    state: "state-1",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: SERVICE,
  });
  for (const [name, value] of Object.entries(overrides)) {
    if (value === null) params.delete(name);
    else params.set(name, value);
  }
  return params;
}

/** A browser navigation to the authorization endpoint. */
function authorize(cookie: string | null, overrides?: Record<string, string | null>) {
  return auth.handler(
    new Request(`${ORIGIN}/api/auth/oauth2/authorize?${authorizeParams(overrides)}`, {
      headers: { accept: "text/html", "sec-fetch-mode": "navigate", ...(cookie ? { cookie } : {}) },
    }),
  );
}

function decide(body: unknown, headers: Record<string, string>): Promise<Response> {
  const request = new NextRequest(`${ORIGIN}/api/account/connected-apps`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: ORIGIN, ...headers },
    body: JSON.stringify(body),
  });
  requestHeaders.current = request.headers;
  return decisionRoute.POST(request);
}

function disconnect(id: string, cookie: string): Promise<Response> {
  const request = new NextRequest(`${ORIGIN}/api/account/connected-apps/${id}`, {
    method: "DELETE",
    headers: { origin: ORIGIN, cookie },
  });
  requestHeaders.current = request.headers;
  return disconnectRoute.DELETE(request, { params: Promise.resolve({ id }) });
}

function token(params: Record<string, string>): Promise<Response> {
  return auth.handler(
    new Request(`${ORIGIN}/api/auth/oauth2/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: CLIENT, ...params }),
    }),
  );
}

interface Tokens {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  scope: string;
}

/** Opens the approval page's query for a signed-in person. */
async function approvalQuery(
  person: Person,
  overrides?: Record<string, string | null>,
): Promise<string> {
  const res = await authorize(person.cookie, overrides);
  const location = res.headers.get("location") ?? "";
  expect(location).toMatch(/^\/connect\/approve\?/);
  return location.slice(location.indexOf("?") + 1);
}

async function approvedCode(
  person: Person,
  overrides?: Record<string, string | null>,
): Promise<string> {
  const res = await decide(
    { accept: true, query: await approvalQuery(person, overrides) },
    { cookie: person.cookie },
  );
  expect(res.status).toBe(200);
  const { url } = (await res.json()) as { url: string };
  expect(url.startsWith(`${CALLBACK}?`)).toBe(true);
  return new URL(url).searchParams.get("code")!;
}

const exchange = (code: string, resource = SERVICE) =>
  token({
    grant_type: "authorization_code",
    code,
    redirect_uri: CALLBACK,
    code_verifier: verifier,
    resource,
  });
const refresh = (refreshToken: string, resource = SERVICE) =>
  token({ grant_type: "refresh_token", refresh_token: refreshToken, resource });

async function connect(person: Person): Promise<Tokens> {
  const res = await exchange(await approvedCode(person));
  expect(res.status).toBe(200);
  return (await res.json()) as Tokens;
}

async function expectInvalidGrant(res: Response) {
  expect(res.status).toBe(400);
  expect(((await res.json()) as { error: string }).error).toBe("invalid_grant");
}

async function refreshTokenRows(person: Person): Promise<number> {
  const { rows } = await pgPool.query(
    `select count(*)::int as n from "oauthRefreshToken" where "userId" = $1`,
    [person.authId],
  );
  return rows[0].n;
}

function auditRows(person: Person, eventType: string) {
  return db
    .selectFrom("app_audit_events")
    .select(["actor_better_auth_user_id", "outcome", "metadata"])
    .where("app_user_id", "=", person.appId)
    .where("event_type", "=", eventType)
    .execute();
}

async function cleanup(): Promise<void> {
  const users = db
    .selectFrom("app_users")
    .select("id")
    .where("primary_email", "like", `${PREFIX}%`);
  await db.transaction().execute(async (trx) => {
    await sql`set local app.audit_retention = 'on'`.execute(trx);
    await trx.deleteFrom("app_audit_events").where("app_user_id", "in", users).execute();
  });
  await db.deleteFrom("app_oauth_clients").where("name", "like", `${PREFIX}%`).execute();
  await db.deleteFrom("app_user_roles").where("app_user_id", "in", users).execute();
  await db.deleteFrom("app_organization_memberships").where("app_user_id", "in", users).execute();
  await db.deleteFrom("app_users").where("primary_email", "like", `${PREFIX}%`).execute();
  await db
    .deleteFrom("app_role_permissions")
    .where("role_id", "in", (eb) =>
      eb.selectFrom("app_roles").select("id").where("key", "like", `${PREFIX}%`),
    )
    .execute();
  await db.deleteFrom("app_roles").where("key", "like", `${PREFIX}%`).execute();
  await db.deleteFrom("app_organizations").where("slug", "like", "dbtest-oauthp-%").execute();
  // The vendor's rows of the fixtures; approvals and tokens go with them.
  await pgPool.query(`delete from "user" where "email" like $1`, [`${PREFIX}%`]);
  await pgPool.query(`delete from "oauthClient" where "clientId" like $1`, [
    "https://agent.dbtest.example/%",
  ]);
}

beforeAll(async () => {
  await cleanup();
  const organization = await db
    .insertInto("app_organizations")
    .values({ slug: `dbtest-oauthp-${randomUUID()}`, name: "OAuth provider test" })
    .returning("id")
    .executeTakeFirstOrThrow();
  organizationId = organization.id;
  admin = await newPerson();
});

beforeEach(() => {
  documents.fetched = [];
});

afterAll(async () => {
  await cleanup();
  // Only at the end: the plugin seeds the configured services when it starts.
  await pgPool.query(`delete from "oauthResource" where "identifier" = any($1)`, [
    [SERVICE, OTHER_SERVICE, `${VOICE}/mcp/voice`, `${VOICE}/mcp/operator`],
  ]);
  await pgPool.end();
});

describe("connecting an app", () => {
  it("issues a short token for the named service once the person approves", async () => {
    const person = await newPerson();
    const tokens = await connect(person);

    expect(tokens.expires_in).toBe(900);
    const jwks = (await (
      await auth.handler(new Request(`${ORIGIN}/api/auth/jwks`))
    ).json()) as JSONWebKeySet;
    const { payload } = await jwtVerify(tokens.access_token, createLocalJWKSet(jwks), {
      issuer: `${ORIGIN}/api/auth`,
      audience: SERVICE,
    });
    expect(payload.sub).toBe(person.authId);
    expect(payload.client_id).toBe(CLIENT);
    expect(String(payload.scope).split(" ").sort()).toEqual(["notes.write", "offline_access"]);
    // Nothing about the person beyond the id.
    expect(JSON.stringify(payload)).not.toContain(person.email);

    expect(await auditRows(person, "connected_app.approved")).toEqual([
      {
        actor_better_auth_user_id: person.authId,
        outcome: "success",
        metadata: {
          clientId: CLIENT,
          resources: [SERVICE],
          scopes: ["notes.write", "offline_access"],
        },
      },
    ]);
  });

  it("replaces the refresh token on each use, and a stolen old one ends the session", async () => {
    const person = await newPerson();
    const first = await connect(person);
    const second = (await (await refresh(first.refresh_token)).json()) as Tokens;
    expect(second.refresh_token).not.toBe(first.refresh_token);
    const third = await refresh(second.refresh_token);
    expect(third.status).toBe(200);
    const latest = ((await third.json()) as Tokens).refresh_token;

    await expectInvalidGrant(await refresh(first.refresh_token));
    await expectInvalidGrant(await refresh(latest));
  });

  it("sends a signed-out visitor to sign in with the request intact", async () => {
    const res = await authorize(null);
    expect(res.status).toBe(302);
    const location = new URL(res.headers.get("location")!, ORIGIN);
    expect(location.pathname).toBe("/connect");
    expect(location.searchParams.get("client_id")).toBe(CLIENT);
    expect(location.searchParams.get("resource")).toBe(SERVICE);
  });

  it("asks again every time, even for an app already approved", async () => {
    const person = await newPerson();
    await connect(person);
    await approvalQuery(person);
    await approvalQuery(person, { redirect_uri: "http://127.0.0.1:49152/callback" });

    const silent = await authorize(person.cookie, { prompt: "none" });
    expect(silent.status).toBe(400);
    expect(await silent.json()).toMatchObject({ error: "interaction_required" });
  });

  it("needs a service, and only one that is configured, with its own scopes", async () => {
    const person = await newPerson();
    const none = await authorize(person.cookie, { resource: null });
    expect(none.status).toBe(400);
    expect(await none.json()).toMatchObject({ error: "invalid_target" });

    const refused: Record<string, string | null>[] = [
      { resource: "https://elsewhere.example/mcp" },
      { scope: "admin.everything" },
      { code_challenge: null, code_challenge_method: null },
    ];
    for (const overrides of refused) {
      const res = await authorize(person.cookie, overrides);
      const location = new URL(res.headers.get("location")!, ORIGIN);
      expect(location.searchParams.get("error"), JSON.stringify(overrides)).toBeTruthy();
      expect(location.searchParams.get("code")).toBeNull();
    }
  });

  it("fetches no metadata from a host that is not allowed", async () => {
    const person = await newPerson();
    const res = await authorize(person.cookie, { client_id: "https://evil.example/client.json" });
    expect(res.headers.get("location") ?? "").not.toContain("/connect/approve");
    expect(documents.fetched).toEqual([]);
  });

  it("refuses a return address the app did not publish", async () => {
    const person = await newPerson();
    const res = await authorize(person.cookie, { redirect_uri: "https://evil.example/callback" });
    const location = res.headers.get("location") ?? "";
    expect(location).not.toContain("/connect/approve");
    expect(new URL(location, ORIGIN).origin).toBe(ORIGIN);
  });
});

describe("the approval page and route", () => {
  it("describes the request in the operator's words", async () => {
    const person = await newPerson();
    const query = Object.fromEntries(new URLSearchParams(await approvalQuery(person)));
    expect(await describeApprovalRequest(query)).toEqual({
      appName: "Test Agent",
      appHost: "agent.dbtest.example",
      services: [{ name: "Notes", permissions: ["Write notes"] }],
      staysConnected: true,
      returnsTo: "agent.dbtest.example",
      returnsToThisComputer: false,
    });
    expect(
      await describeApprovalRequest({ ...query, redirect_uri: "http://127.0.0.1:49152/callback" }),
    ).toMatchObject({ returnsTo: "127.0.0.1:49152", returnsToThisComputer: true });
    // A scope of the other service, an unknown app, no signature: not shown.
    for (const change of [
      { scope: "calendar.read" },
      { client_id: "https://agent.dbtest.example/unknown.json" },
      { sig: undefined },
      { resource: undefined },
    ]) {
      expect(await describeApprovalRequest({ ...query, ...change })).toBeNull();
    }
  });

  it("refuses a request that was changed after it was signed", async () => {
    const person = await newPerson();
    const query = new URLSearchParams(await approvalQuery(person));
    query.set("scope", "notes.write calendar.read offline_access");
    const res = await decide({ accept: true, query: query.toString() }, { cookie: person.cookie });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "approval_expired" });
    expect(await listConnectedApps(person.authId)).toEqual([]);
  });

  it("tells the app when the person says no, and records it", async () => {
    const person = await newPerson();
    const res = await decide(
      { accept: false, query: await approvalQuery(person) },
      { cookie: person.cookie },
    );
    const { url } = (await res.json()) as { url: string };
    expect(url.startsWith(`${CALLBACK}?`)).toBe(true);
    expect(new URL(url).searchParams.get("error")).toBe("access_denied");
    expect(await listConnectedApps(person.authId)).toEqual([]);
    expect(await auditRows(person, "connected_app.declined")).toHaveLength(1);
  });

  it("takes a decision only from the person's own browser session", async () => {
    const person = await newPerson();
    const query = await approvalQuery(person);
    const body = { accept: true, query };
    expect((await decide(body, {})).status).toBe(401);
    // The origin guard stands down under NODE_ENV=test, so not here.
    vi.stubEnv("NODE_ENV", "development");
    try {
      const forged = { cookie: person.cookie, origin: "https://evil.example" };
      expect((await decide(body, forged)).status).toBe(403);
    } finally {
      vi.unstubAllEnvs();
    }
    expect((await decide({ accept: true }, { cookie: person.cookie })).status).toBe(400);

    // An administrator acting as them.
    const ctx = await auth.$context;
    await ctx.internalAdapter.updateUser(admin.authId, { role: "admin" });
    const started = await auth.api.impersonateUser({
      body: { userId: person.authId },
      headers: new Headers({ cookie: await signIn(admin.email) }),
      returnHeaders: true,
    });
    const borrowed = cookiesFrom(started.headers);
    expect((await decide(body, { cookie: borrowed })).status).toBe(403);
    expect((await authorize(borrowed)).status).toBe(403);
    expect(await listConnectedApps(person.authId)).toEqual([]);
  });
});

describe("shutting an app out", () => {
  it("disconnects at the person's request, and only their own", async () => {
    const person = await newPerson();
    const other = await newPerson();
    const tokens = await connect(person);
    const otherTokens = await connect(other);
    const [app] = await listConnectedApps(person.authId);
    expect(app).toMatchObject({
      name: "Test Agent",
      host: "agent.dbtest.example",
      resources: [SERVICE],
      scopes: ["notes.write", "offline_access"],
    });

    expect((await disconnect(app!.id, other.cookie)).status).toBe(404);
    expect((await disconnect(app!.id, person.cookie)).status).toBe(200);
    expect((await disconnect(app!.id, person.cookie)).status).toBe(404);

    expect(await listConnectedApps(person.authId)).toEqual([]);
    expect(await refreshTokenRows(person)).toBe(0);
    await expectInvalidGrant(await refresh(tokens.refresh_token));
    expect((await refresh(otherTokens.refresh_token)).status).toBe(200);
    expect(await auditRows(person, "connected_app.revoked")).toHaveLength(1);
  });

  it("refuses a code or a refresh token whose approval is gone", async () => {
    // What a disconnect racing a token request leaves: the token row without
    // the approval behind it.
    const person = await newPerson();
    const code = await approvedCode(person);
    const drop = () =>
      pgPool.query(`delete from "oauthConsent" where "userId" = $1`, [person.authId]);
    await drop();
    await expectInvalidGrant(await exchange(code));

    const tokens = await connect(person);
    await drop();
    await expectInvalidGrant(await refresh(tokens.refresh_token));
  });

  it("issues nothing while the account is not active, whatever wrote the status", async () => {
    const person = await newPerson();
    const code = await approvedCode(person);
    const setStatus = (status: string) =>
      db.updateTable("app_users").set({ status }).where("id", "=", person.appId).execute();
    await setStatus("blocked");
    await expectInvalidGrant(await exchange(code));

    await setStatus("active");
    const tokens = await connect(person);
    for (const status of ["blocked", "suspended", "deactivated", "pending_approval"]) {
      await setStatus(status);
      await expectInvalidGrant(await refresh(tokens.refresh_token));
    }
    await setStatus("active");
    const ctx = await auth.$context;
    await ctx.internalAdapter.updateUser(person.authId, { banned: true });
    await expectInvalidGrant(await refresh(tokens.refresh_token));

    // The refusals cost the app nothing: it works again once the ban lifts.
    await ctx.internalAdapter.updateUser(person.authId, { banned: false });
    expect((await refresh(tokens.refresh_token)).status).toBe(200);
  });

  it("ends every approval on a block, and reactivating does not bring them back", async () => {
    const person = await newPerson();
    const tokens = await connect(person);
    const change = (newStatus: "blocked" | "active") =>
      performAdminStatusChange({
        actorBetterAuthUserId: admin.authId,
        scope: { kind: "all" },
        targetAppUserId: person.appId,
        newStatus,
        newMembershipStatus: newStatus,
        eventType: `admin.user.${newStatus}`,
      });
    expect(await change("blocked")).toMatchObject({ ok: true });
    expect(await refreshTokenRows(person)).toBe(0);
    expect(await auditRows(person, "connected_app.revoked")).toEqual([
      expect.objectContaining({
        actor_better_auth_user_id: admin.authId,
        metadata: { clientId: CLIENT, reason: "account_status" },
      }),
    ]);

    expect(await change("active")).toMatchObject({ ok: true });
    expect(await listConnectedApps(person.authId)).toEqual([]);
    await expectInvalidGrant(await refresh(tokens.refresh_token));
  });

  it("ends every approval when the account's password is replaced", async () => {
    const person = await newPerson();
    const tokens = await connect(person);
    await revokeBearerCredentialsOf({
      betterAuthUserId: person.authId,
      trigger: "password_reset",
      actorBetterAuthUserId: person.authId,
    });
    await expectInvalidGrant(await refresh(tokens.refresh_token));
    expect(await auditRows(person, "connected_app.revoked")).toHaveLength(1);
  });
});

/**
 * DevResponse Voice's connectors (ADR-0003, "The connected-app exchange"): the
 * app's token, issued by the real provider, against a Voice token for the
 * person's own keys.
 */
describe("exchanging the app's token for a Voice token", () => {
  const HOME = `${VOICE}/mcp/voice`;
  const OPERATOR = `${VOICE}/mcp/operator`;
  let platform: { clientId: string; clientSecret: string };
  let calls = 0;

  async function newOrganization(name: string, id?: string): Promise<string> {
    const row = await db
      .insertInto("app_organizations")
      .values({ ...(id ? { id } : {}), slug: `dbtest-oauthp-${randomUUID()}`, name })
      .returning("id")
      .executeTakeFirstOrThrow();
    return row.id;
  }

  async function give(person: Person, orgId: string, keys: string[]): Promise<void> {
    await db
      .insertInto("app_organization_memberships")
      .values({ app_user_id: person.appId, organization_id: orgId, status: "active" })
      .onConflict((oc) => oc.doNothing())
      .execute();
    const role = await db
      .insertInto("app_roles")
      .values({ organization_id: orgId, key: `${PREFIX}${randomUUID()}`, name: "Voice test" })
      .returning("id")
      .executeTakeFirstOrThrow();
    const permissions = await db
      .selectFrom("app_permissions")
      .select("id")
      .where("key", "in", keys)
      .execute();
    expect(permissions).toHaveLength(keys.length);
    await db
      .insertInto("app_role_permissions")
      .values(permissions.map(({ id }) => ({ role_id: role.id, permission_id: id })))
      .execute();
    await db
      .insertInto("app_user_roles")
      .values({ app_user_id: person.appId, role_id: role.id, organization_id: orgId })
      .execute();
  }

  async function connectVoice(person: Person, resource = HOME): Promise<Tokens> {
    const scope = "voice.read voice.write offline_access";
    const res = await exchange(await approvedCode(person, { resource, scope }), resource);
    expect(res.status).toBe(200);
    return (await res.json()) as Tokens;
  }

  async function swap(subjectToken: string, extra: Record<string, string> = {}) {
    const res = await tokenRoute.POST(
      new NextRequest(`${ORIGIN}/api/v1/auth/token`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          // Its own address, for the endpoint's per-address limit.
          "x-forwarded-for": `10.0.0.${++calls}`,
        },
        body: new URLSearchParams({
          grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
          client_id: platform.clientId,
          client_secret: platform.clientSecret,
          subject_token: subjectToken,
          subject_token_type: "urn:ietf:params:oauth:token-type:access_token",
          resource: `${VOICE}/v1`,
          ...extra,
        }).toString(),
      }),
    );
    const body = (await res.json()) as Record<string, unknown>;
    const claims =
      typeof body.access_token === "string"
        ? (JSON.parse(
            Buffer.from(body.access_token.split(".")[1]!, "base64url").toString(),
          ) as Record<string, unknown>)
        : null;
    return { status: res.status, body, claims };
  }

  beforeAll(async () => {
    await newOrganization("Operator", OPERATOR_ORG);
    const client = await createOauthClient({
      serviceAppUserId: admin.appId,
      organizationId: null,
      name: `${PREFIX}voice`,
      scopes: ["platform.voice.lookup"],
      createdByAppUserId: admin.appId,
    });
    platform = { clientId: client.client_id, clientSecret: client.clientSecret };
  });

  it("carries the person's keys in their only Voice organization", async () => {
    const person = await newPerson();
    const { access_token } = await connectVoice(person);
    // A member with no Voice key has nowhere to use it.
    const none = await swap(access_token);
    expect(none).toMatchObject({
      status: 400,
      body: { code: "organization_required", organizations: [] },
    });

    await give(person, organizationId, ["voice.calls.read", "voice.agents.manage"]);
    const { status, body, claims } = await swap(access_token);
    expect(status).toBe(200);
    const [app] = await listConnectedApps(person.authId);
    expect(claims).toMatchObject({
      aud: "devresponse-voice",
      sub: person.appId,
      org: organizationId,
      cid: `connected_app:${app!.id}`,
    });
    expect(String(claims!.scope).split(" ").sort()).toEqual([
      "voice.agents.manage",
      "voice.calls.read",
    ]);
    expect(body.organization).toEqual({ id: organizationId, name: "OAuth provider test" });
  });

  it("asks which organization when there are several", async () => {
    const person = await newPerson();
    const second = await newOrganization("Second");
    const stranger = await newOrganization("Stranger");
    await give(person, organizationId, ["voice.calls.read"]);
    await give(person, second, ["voice.calls.read"]);
    const { access_token } = await connectVoice(person);
    expect((await swap(access_token)).body).toMatchObject({
      code: "organization_required",
      organizations: [{ id: organizationId }, { id: second, name: "Second" }],
    });
    expect((await swap(access_token, { organization_id: second })).claims?.org).toBe(second);
    expect((await swap(access_token, { organization_id: stranger })).body.code).toBe(
      "invalid_grant",
    );
  });

  it("stops at once when the person disconnects the app or is banned", async () => {
    const person = await newPerson();
    await give(person, organizationId, ["voice.calls.read"]);
    const { access_token } = await connectVoice(person);
    const ctx = await auth.$context;
    await ctx.internalAdapter.updateUser(person.authId, { banned: true });
    expect((await swap(access_token)).status).toBe(400);
    await ctx.internalAdapter.updateUser(person.authId, { banned: false });
    expect((await swap(access_token)).status).toBe(200);
    const [app] = await listConnectedApps(person.authId);
    expect((await disconnect(app!.id, person.cookie)).status).toBe(200);
    expect((await swap(access_token)).body.code).toBe("invalid_grant");
  });

  it("refuses a token for another service, a kit token and a changed one", async () => {
    const person = await newPerson();
    await give(person, organizationId, ["voice.calls.read"]);
    const notes = await connect(person);
    const voice = await connectVoice(person);
    const issued = (await swap(voice.access_token)).body.access_token as string;
    for (const bad of [notes.access_token, issued, `${voice.access_token.slice(0, -4)}AAAA`, "x"]) {
      expect((await swap(bad)).body.code).toBe("invalid_grant");
    }
    expect((await swap(voice.access_token, { client_secret: "wrong" })).status).toBe(401);
  });

  it("keeps the operator keys to the operator connector, and both stay connected", async () => {
    const person = await newPerson();
    await give(person, OPERATOR_ORG, ["voice.calls.read", "voice.ops.read"]);
    const everyday = await connectVoice(person);
    const operator = await connectVoice(person, OPERATOR);
    expect((await swap(everyday.access_token)).claims?.scope).toBe("voice.calls.read");
    const { claims } = await swap(operator.access_token);
    expect(claims?.org).toBe(OPERATOR_ORG);
    expect(String(claims?.scope)).toContain("voice.ops.read");
    // Approving the second connector does not end the first.
    const renewed = await refresh(everyday.refresh_token, HOME);
    expect(renewed.status).toBe(200);
    expect((await swap(((await renewed.json()) as Tokens).access_token)).status).toBe(200);
  });
});

describe("around the edges", () => {
  it("publishes metadata Claude and ChatGPT can use, naming nothing that is closed", async () => {
    const res = await metadataRoute.GET();
    expect(res.status).toBe(200);
    const metadata = (await res.json()) as Record<string, unknown>;
    expect(metadata).toMatchObject({
      issuer: `${ORIGIN}/api/auth`,
      authorization_endpoint: `${ORIGIN}/api/auth/oauth2/authorize`,
      token_endpoint: `${ORIGIN}/api/auth/oauth2/token`,
      jwks_uri: `${ORIGIN}/api/auth/jwks`,
      client_id_metadata_document_supported: true,
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      authorization_response_iss_parameter_supported: true,
    });
    expect(metadata.token_endpoint_auth_methods_supported).toContain("none");
    expect(metadata.scopes_supported).toEqual([
      "offline_access",
      "notes.write",
      "calendar.read",
      "voice.read",
      "voice.write",
    ]);

    for (const [field, value] of Object.entries(metadata)) {
      if (!/_endpoint$|^jwks_uri$/.test(field)) continue;
      const probe = await auth.handler(new Request(String(value), { method: "POST" }));
      const read = await auth.handler(new Request(String(value)));
      expect(probe.status !== 404 || read.status !== 404, field).toBe(true);
    }
    const vendorCopy = await auth.handler(
      new Request(`${ORIGIN}/api/auth/.well-known/oauth-authorization-server`),
    );
    expect(vendorCopy.status).toBe(404);
  });

  it("lets an app give up its own refresh token", async () => {
    const person = await newPerson();
    const tokens = await connect(person);
    const res = await auth.handler(
      new Request(`${ORIGIN}/api/auth/oauth2/revoke`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id: CLIENT,
          token: tokens.refresh_token,
          token_type_hint: "refresh_token",
        }),
      }),
    );
    expect(res.status).toBe(200);
    await expectInvalidGrant(await refresh(tokens.refresh_token));
  });

  it("lists the apps in the person's data export, without a token", async () => {
    const person = await newPerson();
    const tokens = await connect(person);
    const doc = await buildUserDataExport(person.appId);
    expect(doc?.connectedApps).toEqual([
      {
        clientId: CLIENT,
        name: "Test Agent",
        resources: [SERVICE],
        scopes: ["notes.write", "offline_access"],
        approvedAt: expect.any(String),
      },
    ]);
    expect(JSON.stringify(doc)).not.toContain(tokens.refresh_token);
  });

  it("prunes refresh tokens no one can use, and no others", async () => {
    const person = await newPerson();
    const first = await connect(person);
    const second = (await (await refresh(first.refresh_token)).json()) as Tokens;
    expect(await refreshTokenRows(person)).toBe(2);
    await pruneOauthRefreshTokens();
    expect(await refreshTokenRows(person)).toBe(2);

    await pgPool.query(
      `update "oauthRefreshToken" set "revoked" = now() - interval '8 days'
       where "userId" = $1 and ("revoked" is not null or "rotatedAt" is not null)`,
      [person.authId],
    );
    expect(await pruneOauthRefreshTokens(1)).toBeGreaterThanOrEqual(1);
    expect(await refreshTokenRows(person)).toBe(1);
    expect((await refresh(second.refresh_token)).status).toBe(200);
  });
});
