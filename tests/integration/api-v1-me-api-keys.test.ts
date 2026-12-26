import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NextRequest } from "next/server";
import type * as Route from "@/app/api/v1/me/api-keys/route";
import type * as GuardModule from "@/lib/account/guard.server";
import type * as EnvModule from "@/lib/env";

/**
 * /api/v1/me/api-keys — self-service key issuance (was 0% covered).
 * The security contract: a caller may only mint a key carrying scopes it
 * itself holds — a credential can never mint a BROADER credential than
 * itself (design §7). The real scope helpers run; the guard + repo are
 * mocked.
 */
const requireApiAccount = vi.fn();
const listApiKeysForUser = vi.fn();
const createApiKey = vi.fn();
const auditEvent = vi.fn();

// The v1 self-service routes gate on `requireApiAccount` — the problem+json
// rendering of the same account decision (review #45).
vi.mock("@/lib/account/guard.server", async (importOriginal) => ({
  // The confinement helpers are pure and run for REAL (F-01).
  ...(await importOriginal<typeof GuardModule>()),
  requireApiAccount: (...a: unknown[]) => requireApiAccount(...a),
}));
vi.mock("@/lib/api-auth/api-keys.server", () => ({
  listApiKeysForUser: (...a: unknown[]) => listApiKeysForUser(...a),
  createApiKey: (...a: unknown[]) => createApiKey(...a),
}));
vi.mock("@/lib/audit.server", () => ({ auditEvent: (...a: unknown[]) => auditEvent(...a) }));
vi.mock("@/lib/env", async (importOriginal) => ({
  ...(await importOriginal<typeof EnvModule>()),
  getServerEnv: () => ({
    // Read when the auth instance is built (the OAuth provider's issuer).
    BETTER_AUTH_URL: "http://localhost:3000",
    API_KEY_DEFAULT_TTL_DAYS: null,
  }),
}));

function req(init?: { method?: string; body?: unknown }): NextRequest {
  const url = "http://test.local/api/v1/me/api-keys";
  return {
    nextUrl: new URL(url),
    url,
    method: init?.method ?? "GET",
    headers: new Headers({ "content-type": "application/json" }),
    json: async () => init?.body,
  } as unknown as NextRequest;
}

/** actor with explicit caller authority. grantedScopes null = cookie session. */
function actor(opts: { permissions: string[]; grantedScopes: string[] | null; source?: unknown }) {
  return {
    ok: true,
    actor: {
      appUserId: "u1",
      betterAuthUserId: "ba1",
      callerKind: opts.grantedScopes === null ? "session" : "api_key",
      impersonatorId: null,
      grantedScopes: opts.grantedScopes,
      access: { permissions: opts.permissions, organizationId: "o1" },
      source: opts.source,
    },
  };
}

let GET: typeof Route.GET;
let POST: typeof Route.POST;

beforeEach(async () => {
  for (const m of [requireApiAccount, listApiKeysForUser, createApiKey, auditEvent]) m.mockReset();
  listApiKeysForUser.mockResolvedValue([{ id: "k1", name: "k", key_prefix: "drk_live_x" }]);
  createApiKey.mockResolvedValue({
    id: "k-new",
    name: "n",
    key_prefix: "drk_live_y",
    scopes: ["account.read"],
    expires_at: null,
    plaintext: "drk_live_y.SECRET",
  });
  ({ GET, POST } = await import("@/app/api/v1/me/api-keys/route"));
});
afterEach(() => vi.resetModules());

describe("GET /api/v1/me/api-keys", () => {
  it("returns the guard's response when denied", async () => {
    const { NextResponse } = await import("next/server");
    requireApiAccount.mockResolvedValue({
      ok: false,
      response: NextResponse.json({}, { status: 401 }),
    });
    expect((await GET(req())).status).toBe(401);
  });

  it("lists only the CALLER'S OWN keys (self-scoped by appUserId)", async () => {
    requireApiAccount.mockResolvedValue(
      actor({ permissions: ["account.read"], grantedScopes: null }),
    );
    const res = await GET(req());
    expect(res.status).toBe(200);
    expect(listApiKeysForUser).toHaveBeenCalledWith("u1");
  });

  it("F-01: confines a BEARER caller's listing to the org its credential acts in", async () => {
    // Unconfined, a key bound to org A listed the owner's keys in EVERY org —
    // the enumeration step of the cross-tenant rotate takeover.
    requireApiAccount.mockResolvedValue(
      actor({ permissions: ["account.read"], grantedScopes: ["account.read"] }),
    );
    const res = await GET(req());
    expect(res.status).toBe(200);
    expect(listApiKeysForUser).toHaveBeenCalledWith("u1", { organizationId: "o1" });
  });
});

describe("POST /api/v1/me/api-keys — self-ownership of scopes", () => {
  it("400 on an invalid body (strict schema)", async () => {
    requireApiAccount.mockResolvedValue(
      actor({ permissions: ["account.apikeys.manage"], grantedScopes: null }),
    );
    const res = await POST(req({ method: "POST", body: { name: "", scopes: [] } }));
    expect(res.status).toBe(400);
  });

  it("403 invalid_scope when a cookie caller requests an admin scope it does NOT hold", async () => {
    requireApiAccount.mockResolvedValue(
      actor({ permissions: ["account.apikeys.manage"], grantedScopes: null }),
    );
    const res = await POST(
      req({ method: "POST", body: { name: "k", scopes: ["admin.users.read"] } }),
    );
    expect(res.status).toBe(403);
    expect(createApiKey).not.toHaveBeenCalled();
  });

  it("403 when a BEARER caller mints a key broader than its own granted scopes", async () => {
    // The calling credential only holds account.read; it cannot mint a key
    // that can manage api keys.
    requireApiAccount.mockResolvedValue(
      actor({
        permissions: ["account.apikeys.manage", "account.read"],
        grantedScopes: ["account.read"],
      }),
    );
    const res = await POST(
      req({ method: "POST", body: { name: "k", scopes: ["account.apikeys.manage"] } }),
    );
    expect(res.status).toBe(403);
    expect(createApiKey).not.toHaveBeenCalled();
  });

  it("201 and returns the plaintext ONCE for a self-grantable account scope", async () => {
    requireApiAccount.mockResolvedValue(
      actor({ permissions: ["account.apikeys.manage"], grantedScopes: null }),
    );
    const res = await POST(req({ method: "POST", body: { name: "k", scopes: ["account.read"] } }));
    expect(res.status).toBe(201);
    const body = (await res.json()) as { key: string; id: string };
    expect(body.key).toBe("drk_live_y.SECRET");
    expect(createApiKey).toHaveBeenCalledWith(expect.objectContaining({ ownerAppUserId: "u1" }));
  });

  // sec-2: credential minting is throttled per principal. Drain the burst
  // (capacity 30) then prove the next call is rejected 429 before any key is
  // minted. The bucket is reset first so prior cases don't skew the count.
  it("429 rate-limits minting once the per-actor burst is exhausted", async () => {
    const rl = await import("@/lib/http/rate-limit.server");
    rl.__resetRateLimitForTests();
    requireApiAccount.mockResolvedValue(
      actor({ permissions: ["account.apikeys.manage"], grantedScopes: null }),
    );
    let last: Response | undefined;
    for (let i = 0; i < 31; i++) {
      last = await POST(req({ method: "POST", body: { name: "k", scopes: ["account.read"] } }));
    }
    expect(last?.status).toBe(429);
    // The throttled 31st request never reached the key repository.
    expect(createApiKey).toHaveBeenCalledTimes(30);
    // F-130: the v1 429, with the bucket's own wait (one token a second, so 1
    // s; it was a fixed "2") in the header and the body, and counted.
    expect(last?.headers.get("Retry-After")).toBe("1");
    expect(await last?.json()).toMatchObject({ code: "rate_limited", retryAfter: 1 });
    const { rateLimitDenialsTotal } = await import("@/lib/observability/metrics.server");
    const denials = (await rateLimitDenialsTotal.get()).values.find(
      (v) => v.labels.scope === "api.me.apikeys",
    );
    expect(denials?.value).toBe(1);
  });
});

describe("POST /api/v1/me/api-keys — the issuance fence (F-10)", () => {
  const mint = () => POST(req({ method: "POST", body: { name: "k", scopes: ["account.read"] } }));

  beforeEach(async () => {
    (await import("@/lib/http/rate-limit.server")).__resetRateLimitForTests();
  });

  it("hands the caller's own credential to the repository to re-check behind the fence", async () => {
    const source = { kind: "session", sessionId: "sess-1" };
    requireApiAccount.mockResolvedValue(
      actor({ permissions: ["account.apikeys.manage"], grantedScopes: null, source }),
    );

    expect((await mint()).status).toBe(201);
    expect(createApiKey).toHaveBeenCalledWith(expect.objectContaining({ issuedVia: source }));
  });

  it("401 credential_revoked, no key and a denied audit row when the caller was revoked mid-request", async () => {
    // A password reset deleted the caller's session (or revoked its key) while
    // this request ran; the fence refused the insert.
    const { IssuingCredentialRevokedError } = await import("@/lib/api-auth/issuance-fence.server");
    createApiKey.mockRejectedValue(new IssuingCredentialRevokedError());
    requireApiAccount.mockResolvedValue(
      actor({
        permissions: ["account.apikeys.manage"],
        grantedScopes: ["account.apikeys.manage", "account.read"],
        source: { kind: "api_key", id: "k-src" },
      }),
    );

    const res = await mint();

    expect(res.status).toBe(401);
    expect(res.headers.get("content-type")).toBe("application/problem+json");
    expect(res.headers.get("WWW-Authenticate")).toContain('error="invalid_token"');
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ code: "credential_revoked", status: 401 });
    expect(body.key).toBeUndefined();
    expect(auditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: "api_key.create_denied",
        outcome: "denied",
        reason: "issuing_credential_revoked",
        appUserId: "u1",
        metadata: { callerKind: "api_key" },
      }),
    );
    expect(auditEvent).not.toHaveBeenCalledWith(
      expect.objectContaining({ eventType: "api_key.created" }),
    );
  });

  it("any other repository failure is not mistaken for a revocation: a generic id-stamped 500", async () => {
    createApiKey.mockRejectedValue(new Error("db down"));
    requireApiAccount.mockResolvedValue(
      actor({ permissions: ["account.apikeys.manage"], grantedScopes: null }),
    );

    // The route re-throws it; `withV1Route` (F-29) renders the throw as a
    // problem+json 500 carrying the request id instead of Next's bare 500.
    const res = await mint();
    expect(res.status).toBe(500);
    expect(res.headers.get("content-type")).toBe("application/problem+json");
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ code: "internal_error", status: 500 });
    expect(body.requestId).toBe(res.headers.get("x-request-id"));
    expect(JSON.stringify(body)).not.toContain("db down");
    expect(auditEvent).not.toHaveBeenCalled();
  });
});
