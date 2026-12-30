import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { decodeProtectedHeader, exportJWK, generateKeyPair, importJWK, jwtVerify } from "jose";
import { z } from "zod";
import type * as AuthStatusModule from "@/lib/auth-status";
import type * as JwtModule from "@/lib/api-auth/jwt.server";
import { VOICE_MEMBER_PERMISSION_KEYS, VOICE_PERMISSION_KEYS } from "@/lib/voice/permissions";
import { loadVoiceKitTokenSpec } from "../helpers/voice-kit-token-spec";

/**
 * POST /api/v1/auth/token for DevResponse Voice (ADR-0003), checked against
 * the kit's copy of Voice's token spec (docs/contracts/voice/kit-token.json):
 * the real route and the real signer run, and every token, header and
 * response is validated with the spec's own JSON schemas. Credential
 * verification, the session read, access resolution and the audit are mocked.
 * One test per rule; the rule's index in `spec.rules` is in each title.
 */
const spec = loadVoiceKitTokenSpec();
const schema = (name: string) => z.fromJSONSchema(spec.schemas[name] as never);

const VOICE_ORIGIN = "https://voice.example.com";
const VOICE = `${VOICE_ORIGIN}${spec.resource_path}`;
const ORG = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OPERATOR_ORG = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const APP_USER = "11111111-1111-4111-8111-111111111111";

const env = vi.hoisted(() => ({
  API_JWT_ENABLED: true,
  API_KEYS_ENABLED: true,
  API_JWT_PRIVATE_KEY: "",
  API_JWT_AUDIENCE: "devresponse-api",
  API_JWT_ACCESS_TTL_SECONDS: 3600,
  BETTER_AUTH_URL: "https://app.example.com",
  VOICE_PUBLIC_ORIGIN: "https://voice.example.com" as string | undefined,
  VOICE_OPERATOR_ORG_ID: "dddddddd-dddd-4ddd-8ddd-dddddddddddd" as string | undefined,
}));
const auditEvent = vi.fn();
const verifyClientCredentials = vi.fn();
const verifyApiKey = vi.fn();
const isBetterAuthUserBanned = vi.fn();
const getUserAccessContext = vi.fn();
const getSessionByCookieValue = vi.fn();
const verifyConnectedAppToken = vi.fn();
const voiceOrganizationsOf = vi.fn();

vi.mock("@/lib/env", () => ({
  getServerEnv: () => env,
  intFromEnv: (_name: string, fallback: number) => fallback,
}));
vi.mock("@/lib/audit.server", () => ({ auditEvent: (...a: unknown[]) => auditEvent(...a) }));
vi.mock("@/lib/auth-status", async () => {
  const actual = await vi.importActual<typeof AuthStatusModule>("@/lib/auth-status");
  return {
    ...actual,
    getUserAccessContext: (...a: unknown[]) => getUserAccessContext(...a),
  };
});
vi.mock("@/lib/auth-guard", () => ({
  signedSessionToken: async () => "tok",
  getSessionByCookieValue: (...a: unknown[]) => getSessionByCookieValue(...a),
}));
vi.mock("@/lib/voice/connected-app.server", () => ({
  verifyConnectedAppToken: (...a: unknown[]) => verifyConnectedAppToken(...a),
  voiceOrganizationsOf: (...a: unknown[]) => voiceOrganizationsOf(...a),
}));
vi.mock("@/lib/http/rate-limit.server", () => ({
  consumeToken: () => ({ ok: true }),
  rateLimitKey: (s: string, id: string) => `${s}:${id}`,
}));
vi.mock("@/lib/http/rate-limit-shared.server", () => ({
  consumeSharedToken: async () => ({ ok: true }),
}));
vi.mock("@/lib/api-auth/oauth-clients.server", () => ({
  verifyClientCredentials: (...a: unknown[]) => verifyClientCredentials(...a),
}));
vi.mock("@/lib/api-auth/api-keys.server", () => ({
  verifyApiKey: (...a: unknown[]) => verifyApiKey(...a),
}));
vi.mock("@/lib/api-auth/ban-status.server", () => ({
  isBetterAuthUserBanned: (...a: unknown[]) => isBetterAuthUserBanned(...a),
}));
vi.mock("@/db/database", () => ({ db: {} }));

let publicJwk: Record<string, unknown>;
beforeAll(async () => {
  const { privateKey, publicKey } = await generateKeyPair("EdDSA", { extractable: true });
  env.API_JWT_PRIVATE_KEY = JSON.stringify(await exportJWK(privateKey));
  publicJwk = (await exportJWK(publicKey)) as Record<string, unknown>;
});

function req(body: Record<string, string>, headers: Record<string, string> = {}): NextRequest {
  return new NextRequest("http://test.local/api/v1/auth/token", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-forwarded-for": "203.0.113.9",
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

const sessionGrant = (extra: Record<string, string> = {}) =>
  req({
    grant_type: "session",
    session_token: "tok.sig",
    organization_id: ORG,
    resource: VOICE,
    ...extra,
  });

function member(permissions: string[], overrides: Record<string, unknown> = {}) {
  return {
    status: "active",
    membershipStatus: "active",
    appUserId: APP_USER,
    organizationId: ORG,
    permissions: ["shell.view", ...permissions],
    ...overrides,
  };
}

/** Verifies a minted token with the kit's public key and the spec's schemas. */
async function decodeVoiceToken(token: string) {
  const header = decodeProtectedHeader(token);
  expect(schema("token_header").safeParse(header).success).toBe(true);
  const key = await importJWK({ ...publicJwk, alg: "EdDSA" }, "EdDSA");
  const { payload } = await jwtVerify(token, key, {
    issuer: env.BETTER_AUTH_URL,
    audience: spec.audience,
    algorithms: [spec.algorithm],
  });
  const parsed = schema("token_claims").safeParse(payload);
  expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true);
  return payload as Record<string, unknown> & {
    scope: string;
    iat: number;
    exp: number;
    aud: unknown;
  };
}

async function okToken(res: Response) {
  expect(res.status).toBe(200);
  expect(res.headers.get("cache-control")).toBe("no-store");
  const body = (await res.json()) as Record<string, unknown>;
  const parsed = schema("token_response").safeParse(body);
  expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true);
  const claims = await decodeVoiceToken(body.access_token as string);
  expect(body.scope).toBe(claims.scope);
  expect(body.expires_in).toBe(claims.exp - claims.iat);
  return { body, claims };
}

async function problem(res: Response, status: number, code: string) {
  expect(res.status).toBe(status);
  expect(((await res.json()) as { code: string }).code).toBe(code);
}

let POST: (request: NextRequest) => Promise<Response>;

beforeEach(async () => {
  for (const m of [
    auditEvent,
    verifyClientCredentials,
    verifyApiKey,
    isBetterAuthUserBanned,
    getUserAccessContext,
    getSessionByCookieValue,
    verifyConnectedAppToken,
    voiceOrganizationsOf,
  ])
    m.mockReset();
  env.VOICE_PUBLIC_ORIGIN = VOICE_ORIGIN;
  env.VOICE_OPERATOR_ORG_ID = OPERATOR_ORG;
  env.API_JWT_ACCESS_TTL_SECONDS = 3600;
  getSessionByCookieValue.mockResolvedValue({
    session: { id: "sess-1", token: "tok" },
    user: { id: "ba-1" },
  });
  verifyApiKey.mockResolvedValue({
    id: "key-1",
    betterAuthUserId: "ba-1",
    scopes: ["voice.*"],
    organizationId: ORG,
    expiresAt: null,
  });
  verifyClientCredentials.mockResolvedValue({
    clientRowId: "client-row-1",
    betterAuthUserId: "ba-1",
    scopes: ["voice.calls.read", "voice.billing.read"],
    organizationId: ORG,
  });
  isBetterAuthUserBanned.mockResolvedValue(false);
  getUserAccessContext.mockResolvedValue(member([...VOICE_MEMBER_PERMISSION_KEYS]));
  const jwt = (await import("@/lib/api-auth/jwt.server")) as typeof JwtModule;
  jwt.__resetJwtKeyCacheForTests();
  POST = (await import("@/app/api/v1/auth/token/route")).POST;
});
afterEach(() => vi.resetModules());

describe("the session grant (rule 8)", () => {
  it("mints a spec-valid Voice token from the session cookie's value", async () => {
    const { claims } = await okToken(await POST(sessionGrant()));
    expect(getSessionByCookieValue).toHaveBeenCalledWith("tok.sig", expect.any(Headers));
    expect(getUserAccessContext).toHaveBeenCalledWith("ba-1", { organizationId: ORG });
    expect(claims.cid).toBe("session:sess-1");
    expect(claims.org).toBe(ORG);
    expect(claims.scope).toBe(VOICE_MEMBER_PERMISSION_KEYS.join(" "));
    expect(auditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: "token.issued",
        organizationId: ORG,
        metadata: expect.objectContaining({ grantType: "session", audience: spec.audience }),
      }),
    );
  });

  it("accepts the form encoding too", async () => {
    const form = new NextRequest("http://test.local/api/v1/auth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "session",
        session_token: "tok.sig",
        organization_id: ORG,
        resource: VOICE,
      }).toString(),
    });
    await okToken(await POST(form));
  });

  it("refuses an unknown or expired session with invalid_grant", async () => {
    getSessionByCookieValue.mockResolvedValue(null);
    await problem(await POST(sessionGrant()), 400, "invalid_grant");
  });

  it("never reads the session from a Cookie header", async () => {
    const res = await POST(
      req(
        { grant_type: "session", organization_id: ORG, resource: VOICE },
        { cookie: "better-auth.session_token=tok.sig" },
      ),
    );
    await problem(res, 400, "invalid_grant");
    expect(getSessionByCookieValue).not.toHaveBeenCalled();
  });

  it("refuses an impersonated session, auditing the admin behind it", async () => {
    getSessionByCookieValue.mockResolvedValue({
      session: { id: "sess-1", impersonatedBy: "ba-admin" },
      user: { id: "ba-1" },
    });
    await problem(await POST(sessionGrant()), 400, "invalid_grant");
    expect(auditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: "token.denied",
        actorBetterAuthUserId: "ba-admin",
        reason: "impersonated_session",
      }),
    );
  });

  it("refuses a user who is not an active member of an active organization (rule 1)", async () => {
    getUserAccessContext.mockResolvedValue(
      member([], { membershipStatus: null, organizationId: null }),
    );
    await problem(await POST(sessionGrant()), 400, "invalid_grant");
    getUserAccessContext.mockResolvedValue(member([], { membershipStatus: "suspended" }));
    await problem(await POST(sessionGrant()), 400, "invalid_grant");
  });

  it("refuses a banned user", async () => {
    isBetterAuthUserBanned.mockResolvedValue(true);
    await problem(await POST(sessionGrant()), 400, "invalid_grant");
  });

  it("refuses an organization_id that is not a kit ID", async () => {
    await problem(await POST(sessionGrant({ organization_id: "acme" })), 400, "invalid_grant");
    expect(getSessionByCookieValue).not.toHaveBeenCalled();
  });

  it("mints for Voice only: no resource, or the kit's own, is invalid_target (rule 11)", async () => {
    await problem(
      await POST(req({ grant_type: "session", session_token: "t", organization_id: ORG })),
      400,
      "invalid_target",
    );
    await problem(
      await POST(sessionGrant({ resource: "https://app.example.com/api/v1" })),
      400,
      "invalid_target",
    );
  });
});

describe("the resource (rules 2 and 11)", () => {
  it("is Voice's origin plus /v1, and its audience is one string", async () => {
    const { claims } = await okToken(await POST(sessionGrant({ resource: `${VOICE}/` })));
    expect(claims.aud).toBe(spec.audience);
  });

  it("is invalid_target with a query, another path, or no VOICE_PUBLIC_ORIGIN", async () => {
    await problem(await POST(sessionGrant({ resource: `${VOICE}?x=1` })), 400, "invalid_target");
    await problem(
      await POST(sessionGrant({ resource: `${VOICE_ORIGIN}/v2` })),
      400,
      "invalid_target",
    );
    env.VOICE_PUBLIC_ORIGIN = undefined;
    await problem(await POST(sessionGrant()), 400, "invalid_target");
  });

  it("gives a token the kit's own API refuses", async () => {
    const { body } = await okToken(await POST(sessionGrant()));
    const jwt = (await import("@/lib/api-auth/jwt.server")) as typeof JwtModule;
    await expect(jwt.verifyAccessToken(body.access_token as string)).rejects.toBeInstanceOf(
      jwt.AccessTokenAudienceError,
    );
  });
});

describe("the lifetime (rule 3)", () => {
  it("is at most 900 s, whatever API_JWT_ACCESS_TTL_SECONDS says", async () => {
    const { claims } = await okToken(await POST(sessionGrant()));
    expect(claims.exp - claims.iat).toBe(spec.max_lifetime_seconds);
  });

  it("follows a shorter configured lifetime", async () => {
    env.API_JWT_ACCESS_TTL_SECONDS = 300;
    const { claims } = await okToken(await POST(sessionGrant()));
    expect(claims.exp - claims.iat).toBe(300);
  });

  it("never passes an API key's own expiry", async () => {
    verifyApiKey.mockResolvedValue({
      id: "key-1",
      betterAuthUserId: "ba-1",
      scopes: ["voice.*"],
      organizationId: ORG,
      expiresAt: new Date(Date.now() + 120_500),
    });
    const { claims } = await okToken(
      await POST(req({ grant_type: "api_key", api_key: "drk_live_x", resource: VOICE })),
    );
    expect(claims.exp - claims.iat).toBe(120);
  });
});

describe("the scope (rules 4 and 5)", () => {
  it("is the keys the person holds now, never the credential's stored ones", async () => {
    // The key stores voice.* but the person now holds only one Voice key.
    getUserAccessContext.mockResolvedValue(member(["voice.calls.read", "admin.users.read"]));
    const { claims } = await okToken(
      await POST(req({ grant_type: "api_key", api_key: "drk_live_x", resource: VOICE })),
    );
    expect(claims.scope).toBe("voice.calls.read");
    expect(claims.cid).toBe("api_key:key-1");
  });

  it("is narrowed by an OAuth client's stored scopes", async () => {
    const { claims } = await okToken(
      await POST(
        req({
          grant_type: "client_credentials",
          client_id: "c",
          client_secret: "s",
          resource: VOICE,
        }),
      ),
    );
    expect(claims.scope).toBe("voice.calls.read voice.billing.read");
    expect(claims.cid).toBe("oauth_client:client-row-1");
  });

  it("is narrowed by the request, with wildcards expanded and never echoed", async () => {
    const { claims } = await okToken(
      await POST(sessionGrant({ scope: "voice.billing.* voice.calls.read" })),
    );
    expect(claims.scope).toBe("voice.calls.read voice.billing.read voice.billing.manage");
    expect(claims.scope).not.toContain("*");
  });

  it("refuses a request naming any scope that is not a Voice key", async () => {
    const res = await POST(sessionGrant({ scope: "voice.calls.read admin.users.read" }));
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      code: "invalid_scope",
      invalidScopes: ["admin.users.read"],
    });
  });

  it("carries no other kit scope, even from a `*` credential (rule 4)", async () => {
    verifyApiKey.mockResolvedValue({
      id: "key-1",
      betterAuthUserId: "ba-1",
      scopes: ["*"],
      organizationId: ORG,
      expiresAt: null,
    });
    getUserAccessContext.mockResolvedValue(
      member(["admin.users.read", "platform.voice.lookup", "voice.calls.read"]),
    );
    const { claims } = await okToken(
      await POST(req({ grant_type: "api_key", api_key: "drk_live_x", resource: VOICE })),
    );
    expect(claims.scope).toBe("voice.calls.read");
  });

  it("may be empty", async () => {
    getUserAccessContext.mockResolvedValue(member([]));
    const { body } = await okToken(await POST(sessionGrant()));
    expect(body.scope).toBe("");
  });

  it("needs a credential bound to an organization", async () => {
    verifyApiKey.mockResolvedValue({
      id: "key-1",
      betterAuthUserId: "ba-1",
      scopes: ["voice.*"],
      organizationId: null,
      expiresAt: null,
    });
    await problem(
      await POST(req({ grant_type: "api_key", api_key: "drk_live_x", resource: VOICE })),
      400,
      "invalid_request",
    );
  });
});

describe("the operator keys (rule 6)", () => {
  const WITHOUT_OPERATOR_KEYS = VOICE_PERMISSION_KEYS.filter(
    (key) => !key.startsWith("voice.ops."),
  ).join(" ");

  it("are left out for any organization but the operator's", async () => {
    getUserAccessContext.mockResolvedValue(member([...VOICE_PERMISSION_KEYS]));
    const { claims } = await okToken(await POST(sessionGrant()));
    expect(claims.scope).toBe(WITHOUT_OPERATOR_KEYS);
  });

  it("are carried for the operator's organization", async () => {
    getUserAccessContext.mockResolvedValue(
      member([...VOICE_PERMISSION_KEYS], { organizationId: OPERATOR_ORG }),
    );
    const { claims } = await okToken(await POST(sessionGrant({ organization_id: OPERATOR_ORG })));
    expect(claims.scope).toBe(VOICE_PERMISSION_KEYS.join(" "));
  });

  it("are never carried while VOICE_OPERATOR_ORG_ID is unset", async () => {
    env.VOICE_OPERATOR_ORG_ID = undefined;
    getUserAccessContext.mockResolvedValue(
      member([...VOICE_PERMISSION_KEYS], { organizationId: OPERATOR_ORG }),
    );
    const { claims } = await okToken(await POST(sessionGrant({ organization_id: OPERATOR_ORG })));
    expect(claims.scope).toBe(WITHOUT_OPERATOR_KEYS);
  });
});

describe("the claims (rules 7 and 15)", () => {
  it("carry the kit user ID the user lookup accepts in sub, and a unique jti", async () => {
    const first = await okToken(await POST(sessionGrant()));
    const second = await okToken(await POST(sessionGrant()));
    expect(first.claims.sub).toBe(APP_USER);
    expect(first.claims.jti).not.toBe(second.claims.jti);
    expect(String(first.claims.cid)).toMatch(new RegExp(spec.token_source.pattern));
  });
});

describe("the platform client at the token endpoint (rule 12)", () => {
  const PLATFORM = "platform.voice.lookup";
  const clientGrant = (extra: Record<string, string> = {}) =>
    req({ grant_type: "client_credentials", client_id: "c", client_secret: "s", ...extra });

  beforeEach(() => {
    verifyClientCredentials.mockResolvedValue({
      clientRowId: "platform-row",
      betterAuthUserId: "ba-1",
      scopes: [PLATFORM],
      organizationId: null,
    });
    getUserAccessContext.mockResolvedValue(member([], { organizationId: null }));
  });

  it("mints a kit v1 token carrying exactly the platform scope", async () => {
    const res = await POST(clientGrant());
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.scope).toBe(PLATFORM);
    const key = await importJWK({ ...publicJwk, alg: "EdDSA" }, "EdDSA");
    const { payload } = await jwtVerify(body.access_token, key);
    expect(payload.aud).toBe("devresponse-api");
  });

  it("refuses a Voice or MCP token for it (invalid_target)", async () => {
    for (const resource of [VOICE, "https://app.example.com/api/mcp"]) {
      const res = await POST(clientGrant({ resource }));
      expect(res.status).toBe(400);
      expect((await res.json()).code).toBe("invalid_target");
    }
  });

  it("refuses a client holding the scope beside others, or bound to an organization", async () => {
    for (const verified of [
      { scopes: [PLATFORM, "admin.users.read"], organizationId: null },
      { scopes: [PLATFORM], organizationId: ORG },
    ]) {
      verifyClientCredentials.mockResolvedValue({
        clientRowId: "platform-row",
        betterAuthUserId: "ba-1",
        ...verified,
      });
      getUserAccessContext.mockResolvedValue(member([]));
      const res = await POST(clientGrant());
      expect(res.status).toBe(401);
      expect((await res.json()).code).toBe("invalid_client");
    }
  });
});

describe("the token exchange for a connected app (rules 9 and 10)", () => {
  const PLATFORM = {
    clientRowId: "platform-1",
    betterAuthUserId: "ba-super",
    scopes: ["platform.voice.lookup"],
    organizationId: null,
  };
  const HOME = { id: ORG, name: "Home" };
  const SECOND = { id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", name: "Second" };
  const exchange = (extra: Record<string, string> = {}) =>
    req({
      grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
      client_id: "voice",
      client_secret: "s",
      subject_token: "a.b.c",
      subject_token_type: "urn:ietf:params:oauth:token-type:access_token",
      resource: VOICE,
      ...extra,
    });
  const subject = (connector = "organization") => ({
    approvalId: "approval-1",
    betterAuthUserId: "ba-1",
    clientId: "https://claude.ai/app.json",
    connector,
  });

  beforeEach(() => {
    verifyClientCredentials.mockResolvedValue(PLATFORM);
    verifyConnectedAppToken.mockResolvedValue(subject());
    voiceOrganizationsOf.mockResolvedValue([HOME]);
  });

  it("mints a Voice token for the person, naming the approval as its source", async () => {
    const { body, claims } = await okToken(await POST(exchange()));
    expect(schema("connected_app_token_response").safeParse(body).success).toBe(true);
    expect(claims).toMatchObject({
      sub: APP_USER,
      org: ORG,
      cid: "connected_app:approval-1",
      scope: VOICE_MEMBER_PERMISSION_KEYS.join(" "),
    });
    expect(body).toMatchObject({ organization: HOME, organizations: [HOME] });
    // The person's own access, not the platform client's owner's.
    expect(getUserAccessContext).toHaveBeenCalledWith("ba-1", { organizationId: ORG });
    expect(auditEvent).toHaveBeenCalledWith(
      expect.objectContaining({ eventType: "token.issued", actorBetterAuthUserId: "ba-1" }),
    );
  });

  it("is only for Voice's platform client", async () => {
    for (const client of [
      null,
      { ...PLATFORM, scopes: ["voice.*"] },
      { ...PLATFORM, scopes: ["platform.voice.lookup", "voice.*"] },
      { ...PLATFORM, organizationId: ORG },
    ]) {
      verifyClientCredentials.mockResolvedValue(client);
      await problem(await POST(exchange()), 401, "invalid_client");
    }
    await problem(await POST(exchange({ client_secret: "" })), 401, "invalid_client");
    expect(verifyConnectedAppToken).not.toHaveBeenCalled();
  });

  it("refuses a token it cannot verify, another token type and another resource", async () => {
    await problem(await POST(exchange({ subject_token_type: "jwt" })), 400, "invalid_grant");
    await problem(
      await POST(exchange({ resource: "https://app.example.com/api/v1" })),
      400,
      "invalid_target",
    );
    verifyConnectedAppToken.mockResolvedValue(null);
    await problem(await POST(exchange()), 400, "invalid_grant");
  });

  it("lists the organizations when there are several, and takes only one of them", async () => {
    voiceOrganizationsOf.mockResolvedValue([HOME, SECOND]);
    const res = await POST(exchange());
    expect(res.status).toBe(400);
    const body = (await res.json()) as unknown;
    expect(schema("organization_required").safeParse(body).success).toBe(true);
    expect(body).toMatchObject({ organizations: [HOME, SECOND] });

    const { claims } = await okToken(await POST(exchange({ organization_id: SECOND.id })));
    expect(claims.org).toBe(SECOND.id);
    await problem(await POST(exchange({ organization_id: OPERATOR_ORG })), 400, "invalid_grant");
    await problem(await POST(exchange({ organization_id: "nope" })), 400, "invalid_grant");

    voiceOrganizationsOf.mockResolvedValue([]);
    await problem(await POST(exchange()), 400, "organization_required");
  });

  it("carries the operator keys through the operator connector only", async () => {
    getUserAccessContext.mockResolvedValue(member([...VOICE_PERMISSION_KEYS]));
    voiceOrganizationsOf.mockResolvedValue([{ id: OPERATOR_ORG, name: "Operator" }]);
    const everyday = await okToken(await POST(exchange()));
    expect(everyday.claims.org).toBe(OPERATOR_ORG);
    expect(everyday.claims.scope).not.toContain("voice.ops.");

    verifyConnectedAppToken.mockResolvedValue(subject("operator"));
    const operator = await okToken(await POST(exchange({ organization_id: ORG })));
    expect(operator.claims.org).toBe(OPERATOR_ORG);
    expect(operator.claims.scope).toContain("voice.ops.manage");
    expect(voiceOrganizationsOf).toHaveBeenLastCalledWith("ba-1", "operator", OPERATOR_ORG);

    voiceOrganizationsOf.mockResolvedValue([]);
    await problem(await POST(exchange()), 400, "invalid_grant");
  });

  it("refuses a banned or blocked person with invalid_grant", async () => {
    isBetterAuthUserBanned.mockResolvedValue(true);
    await problem(await POST(exchange()), 400, "invalid_grant");
    isBetterAuthUserBanned.mockResolvedValue(false);
    getUserAccessContext.mockResolvedValue(member([], { membershipStatus: "suspended" }));
    await problem(await POST(exchange()), 400, "invalid_grant");
  });
});
