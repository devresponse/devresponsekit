import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import type * as AuthStatusModule from "@/lib/auth-status";
import type * as RateLimitModule from "@/lib/http/rate-limit.server";
import type * as MetricsModule from "@/lib/observability/metrics.server";
import { meteredBody } from "../helpers/request-body";

/**
 * POST /api/v1/auth/token — limiter KEYING (review #11).
 *
 * The pre-auth bucket used to be keyed on the unauthenticated, attacker-
 * supplied `client_id`, so anyone who knew a victim's public id could drain
 * the victim's budget from any network, an attacker could escape the per-IP
 * bucket by rotating ids, and attacker-chosen strings became limiter keys.
 *
 * Contract pinned here:
 *   - every request first takes from a wide per-IP bucket, before its body is read;
 *   - pre-auth buckets are keyed on the trusted client IP + a global floor;
 *   - the IP bucket is checked FIRST and the global floor is charged only for
 *     a request it admitted, so one IP cannot drain the floor (F-18);
 *   - a request over the wide bucket is refused before its body is read;
 *   - a session cookie THIS deployment signed has a bucket of its own and takes
 *     neither the strict IP bucket nor the floor, so the people behind one
 *     satellite server don't share one budget; an unsigned one gains nothing;
 *   - a per-credential bucket exists ONLY after the credential verified;
 *   - unknown / random ids never allocate a bucket;
 *   - legitimate bursts still 429 with problem+json + `Retry-After`;
 *   - the deployment-wide floor still applies across IPs.
 *
 * The REAL token-bucket limiter runs (wrapped in a recording spy so the
 * exact keys can be asserted); credential verification, persistence and
 * minting are mocked. The pre-auth floors consume from the SHARED Postgres
 * bucket in production (review #98); here `consumeSharedToken` is routed
 * through the same in-memory bucket + spy, so the KEYING contract this suite
 * pins is asserted across both primitives without a database. The clock is
 * frozen (`Date` only), so no bucket refills mid-test and the budgets below
 * are exact.
 */
const env = vi.hoisted(() => ({
  API_JWT_ENABLED: true,
  API_KEYS_ENABLED: true,
  API_JWT_PRIVATE_KEY: "{}",
  BETTER_AUTH_URL: "https://app.example.com",
  API_JWT_AUDIENCE: "devresponse-api",
  API_JWT_ACCESS_TTL_SECONDS: 900,
  VOICE_PUBLIC_ORIGIN: "https://voice.example.com",
}));
const consumeToken = vi.hoisted(() => vi.fn());
/**
 * The denial counter the limiter module increments (F-130: the route's 429 is
 * counted there, by `rateLimitedProblemResponse`). The mocked limiter module
 * is built once for the file, so its counter is the one loaded with it, not a
 * fresh copy imported after `vi.resetModules()`.
 */
const limiterMetrics = vi.hoisted(() => ({
  counter: undefined as undefined | typeof MetricsModule.rateLimitDenialsTotal,
}));
const auditEvent = vi.fn();
const verifyClientCredentials = vi.fn();
const verifyApiKey = vi.fn();
const isBetterAuthUserBanned = vi.fn();
const mintAccessToken = vi.fn();
const getUserAccessContext = vi.fn();
const signedSessionToken = vi.fn();
const getSessionByCookieValue = vi.fn();
const mintVoiceAccessToken = vi.fn();

// `intFromEnv` backs TRUSTED_PROXY_COUNT in client-ip.ts; the default (1) is
// the topology under test (one trusted proxy → rightmost XFF entry).
vi.mock("@/lib/env", () => ({
  getServerEnv: () => env,
  intFromEnv: (_name: string, fallback: number) => fallback,
}));
vi.mock("@/lib/audit.server", () => ({ auditEvent: (...a: unknown[]) => auditEvent(...a) }));
vi.mock("@/lib/auth-status", async () => {
  const actual = await vi.importActual<typeof AuthStatusModule>("@/lib/auth-status");
  return { ...actual, getUserAccessContext: (id: string) => getUserAccessContext(id) };
});
vi.mock("@/lib/http/rate-limit.server", async () => {
  const actual = await vi.importActual<typeof RateLimitModule>("@/lib/http/rate-limit.server");
  limiterMetrics.counter = (
    await vi.importActual<typeof MetricsModule>("@/lib/observability/metrics.server")
  ).rateLimitDenialsTotal;
  consumeToken.mockImplementation(actual.consumeToken);
  return { ...actual, consumeToken: (...a: unknown[]) => consumeToken(...a) };
});
vi.mock("@/lib/http/rate-limit-shared.server", () => ({
  consumeSharedToken: async (...a: unknown[]) => consumeToken(...a),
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
vi.mock("@/lib/api-auth/jwt.server", () => ({
  mintAccessToken: (...a: unknown[]) => mintAccessToken(...a),
  mintVoiceAccessToken: (...a: unknown[]) => mintVoiceAccessToken(...a),
}));
vi.mock("@/lib/auth-guard", () => ({
  signedSessionToken: (...a: unknown[]) => signedSessionToken(...a),
  getSessionByCookieValue: (...a: unknown[]) => getSessionByCookieValue(...a),
}));
vi.mock("@/db/database", () => ({ db: {} }));

const VICTIM_ID = "drkc_victim000000000000000";
const VICTIM_SECRET = "drkcsec_correct";
const IP_A = "203.0.113.10";
const IP_B = "198.51.100.20";
const IP_A_KEY = `api.token:ip:${IP_A}`;
/** The wide bucket every request takes from first, and its burst. */
const IP_A_REQUEST_KEY = `api.token.request:ip:${IP_A}`;
const REQUEST_CAPACITY = 300;
const ORG = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const GLOBAL_KEY = "api.token:__global__";
/** The global floor's burst (TOKEN_GLOBAL_LIMIT.capacity in the route). */
const GLOBAL_CAPACITY = 300;

/** The i-th of a run of distinct client IPs. */
function freshIp(i: number): string {
  return `10.${(i >> 16) & 255}.${(i >> 8) & 255}.${i & 255}`;
}

function req(ip: string, body: Record<string, string> | ReadableStream<Uint8Array>): NextRequest {
  return new NextRequest("http://test.local/api/v1/auth/token", {
    method: "POST",
    // Default TRUSTED_PROXY_COUNT=1 → the rightmost XFF entry is the trusted hop.
    headers: { "content-type": "application/json", "x-forwarded-for": ip },
    body: body instanceof ReadableStream ? body : JSON.stringify(body),
    duplex: "half",
  } as ConstructorParameters<typeof NextRequest>[1]);
}

function mint(ip: string, clientId = VICTIM_ID, secret = VICTIM_SECRET): Promise<Response> {
  return POST(
    req(ip, { grant_type: "client_credentials", client_id: clientId, client_secret: secret }),
  );
}

/** The Voice UI's server asking for the person whose session cookie it holds. */
function sessionGrant(ip: string, cookieValue: string): Promise<Response> {
  return POST(
    req(ip, {
      grant_type: "session",
      session_token: cookieValue,
      organization_id: ORG,
      resource: "https://voice.example.com/v1",
    }),
  );
}

/** Every limiter key the route consumed from, in call order. */
function consumedKeys(): string[] {
  return consumeToken.mock.calls.map((c) => String(c[0]));
}

let POST: (request: NextRequest) => Promise<Response>;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-09-23T12:00:00Z"));
  for (const m of [
    auditEvent,
    verifyClientCredentials,
    verifyApiKey,
    isBetterAuthUserBanned,
    mintAccessToken,
    getUserAccessContext,
    signedSessionToken,
    getSessionByCookieValue,
    mintVoiceAccessToken,
  ])
    m.mockReset();
  const rl = await import("@/lib/http/rate-limit.server");
  rl.__resetRateLimitForTests();
  consumeToken.mockClear();
  const metrics = await import("@/lib/observability/metrics.server");
  metrics.__resetMetricsForTests();

  // Only the victim's real secret verifies; everything else is a wrong guess.
  verifyClientCredentials.mockImplementation(async (id: string, secret: string) =>
    id === VICTIM_ID && secret === VICTIM_SECRET
      ? { betterAuthUserId: "ba-victim", scopes: ["account.read"], organizationId: "o1" }
      : null,
  );
  verifyApiKey.mockResolvedValue(null);
  isBetterAuthUserBanned.mockResolvedValue(false);
  getUserAccessContext.mockResolvedValue({
    status: "active",
    membershipStatus: "active",
    appUserId: "u-victim",
    permissions: [],
  });
  mintAccessToken.mockResolvedValue({
    token: "eyJ.signed",
    expiresInSeconds: 900,
    scopes: ["account.read"],
  });
  // `<token>.good` is a cookie this deployment signed; anything else is a guess.
  signedSessionToken.mockImplementation(async (value: string) =>
    value.endsWith(".good") ? value.slice(0, -".good".length) : null,
  );
  const sessionIds = new Map<string, string>();
  getSessionByCookieValue.mockImplementation(async (value: string) => {
    if (!value.endsWith(".good")) return null;
    const id = sessionIds.get(value) ?? `s-${sessionIds.size + 1}`;
    sessionIds.set(value, id);
    return { user: { id: "ba-1" }, session: { id } };
  });
  mintVoiceAccessToken.mockResolvedValue({ token: "eyJ.voice", expiresInSeconds: 900, scopes: [] });
  POST = (await import("@/app/api/v1/auth/token/route")).POST;
});
afterEach(() => {
  vi.useRealTimers();
  vi.resetModules();
});

describe("POST /api/v1/auth/token limiter keying (review #11)", () => {
  it("(a) wrong-secret spam from IP A — past the GLOBAL burst — never 429s the victim on IP B", async () => {
    // Attacker: more wrong-secret attempts against the victim's PUBLIC id
    // than the global floor holds in total, all from one IP. The first 10
    // burn IP A's burst (401), the rest are throttled — on IP A.
    const attempts = GLOBAL_CAPACITY + 100;
    const attackerStatuses: number[] = [];
    for (let i = 0; i < attempts; i++) {
      attackerStatuses.push((await mint(IP_A, VICTIM_ID, "wrong")).status);
    }
    expect(attackerStatuses.slice(0, 10)).toEqual(Array(10).fill(401));
    expect(attackerStatuses.slice(10)).toEqual(Array(attempts - 10).fill(429));
    const attackerKeys = consumedKeys();

    // The attacker's requests never touched a credential-scoped bucket.
    expect(attackerKeys.some((k) => k.startsWith("api.token.credential:"))).toBe(false);
    expect(attackerKeys.some((k) => k.includes(VICTIM_ID))).toBe(false);

    // Victim, from its own network: a full 10-token burst still mints.
    for (let i = 0; i < 10; i++) {
      const res = await mint(IP_B);
      expect(res.status).toBe(200);
    }
    expect(mintAccessToken).toHaveBeenCalledTimes(10);

    // F-18: because only the 10 requests IP A's own bucket admitted were
    // charged to the deployment-wide floor. When the floor was taken first,
    // every one of them was: 300 drained it, and from then on one IP at the
    // refill rate held it at zero and 429'd every tenant's token mint.
    expect(attackerKeys.filter((k) => k === GLOBAL_KEY)).toHaveLength(10);
  });

  it("(b) unknown / rotating client_ids never allocate a bucket and cannot escape the IP bucket", async () => {
    const statuses: number[] = [];
    const ids: string[] = [];
    for (let i = 0; i < 15; i++) {
      const id = `drkc_random${i}_${crypto.randomUUID()}`;
      ids.push(id);
      statuses.push((await mint(IP_A, id, "guess")).status);
    }
    // Rotating ids buys nothing: the per-IP bucket (capacity 10) still trips.
    expect(statuses.slice(0, 10)).toEqual(Array(10).fill(401));
    expect(statuses.slice(10)).toEqual(Array(5).fill(429));

    // No limiter key ever contained an attacker-chosen id; the only keys
    // are the global floor and the two trusted-IP buckets.
    const keys = consumedKeys();
    for (const id of ids) expect(keys.some((k) => k.includes(id))).toBe(false);
    expect(new Set(keys)).toEqual(new Set([GLOBAL_KEY, IP_A_KEY, IP_A_REQUEST_KEY]));
  });

  it("(c) a legitimate burst beyond the per-IP budget still 429s with problem+json + Retry-After", async () => {
    const denials = async () =>
      (await limiterMetrics.counter!.get()).values.find((v) => v.labels.scope === "api.token")
        ?.value ?? 0;
    const before = await denials();
    let last: Response | undefined;
    for (let i = 0; i < 11; i++) last = await mint(IP_A);
    expect(last?.status).toBe(429);
    expect(last?.headers.get("Retry-After")).toMatch(/^\d+$/);
    expect(last?.headers.get("Cache-Control")).toBe("no-store");
    const body = (await last!.json()) as { code: string; retryAfter: number };
    expect(body.code).toBe("rate_limited");
    expect(body.retryAfter).toBeGreaterThanOrEqual(1);
    // The 11th request was refused before any verification work.
    expect(verifyClientCredentials).toHaveBeenCalledTimes(10);
    expect(mintAccessToken).toHaveBeenCalledTimes(10);

    // The denial is visible to operators on the metrics scrape.
    expect(await denials()).toBe(before + 1);
  });

  it("(c') a VERIFIED credential gets its own bucket, shared across the networks it mints from", async () => {
    // 10 mints from IP A: both the IP-A bucket and the victim's credential
    // bucket are drained.
    for (let i = 0; i < 10; i++) expect((await mint(IP_A)).status).toBe(200);
    expect(consumedKeys()).toContain(`api.token.credential:${VICTIM_ID}`);

    // The 11th mint from a fresh IP passes the IP bucket but trips the
    // credential bucket — fair-share per credential, keyed only post-verify.
    const res = await mint(IP_B);
    expect(res.status).toBe(429);
    expect(verifyClientCredentials).toHaveBeenCalledTimes(11);
    expect(mintAccessToken).toHaveBeenCalledTimes(10);
  });

  it("(b') api_key grant: a verified key's bucket is keyed on the key id, an unverified one allocates none", async () => {
    verifyApiKey.mockImplementation(async (key: string) =>
      key === "drk_live_good"
        ? {
            id: "key-1",
            betterAuthUserId: "ba-victim",
            scopes: ["account.read"],
            organizationId: "o1",
          }
        : null,
    );
    const bad = req(IP_A, { grant_type: "api_key", api_key: "drk_live_bad" });
    expect((await POST(bad)).status).toBe(401);
    expect(consumedKeys().some((k) => k.startsWith("api.token.credential:"))).toBe(false);

    const good = req(IP_A, { grant_type: "api_key", api_key: "drk_live_good" });
    expect((await POST(good)).status).toBe(200);
    expect(consumedKeys()).toContain("api.token.credential:key-1");
    // The plaintext key never becomes a limiter key.
    expect(consumedKeys().some((k) => k.includes("drk_live_good"))).toBe(false);
  });

  it("(d) the global floor still caps many IPs, and is charged only after an IP bucket admits (F-18)", async () => {
    // IP A: 40 requests, 10 admitted by its bucket. Each admitted request
    // consults its IP bucket and THEN the floor; each refused one consults
    // its IP bucket alone.
    for (let i = 0; i < 40; i++) await mint(IP_A, "drkc_other", "x");
    expect(consumedKeys()).toEqual([
      ...Array.from({ length: 10 }, () => [IP_A_REQUEST_KEY, IP_A_KEY, GLOBAL_KEY]).flat(),
      ...Array.from({ length: 30 }, () => [IP_A_REQUEST_KEY, IP_A_KEY]).flat(),
    ]);

    // So the floor has 300 - 10 tokens left, not 300 - 40: that many
    // requests, each from a fresh IP, all reach credential verification…
    const remaining = GLOBAL_CAPACITY - 10;
    const statuses: number[] = [];
    for (let i = 0; i < remaining; i++) {
      statuses.push((await mint(freshIp(i), "drkc_other", "x")).status);
    }
    expect(statuses).toEqual(Array(remaining).fill(401));

    // …and the next fresh IP is refused by the deployment-wide floor, which
    // it reaches only AFTER its own bucket admitted it: that bucket spent a
    // token (the accepted trade-off of checking the IP first).
    consumeToken.mockClear();
    const last = await mint(freshIp(remaining), "drkc_other", "x");
    expect(last.status).toBe(429);
    expect(last.headers.get("Retry-After")).toBe("1"); // the floor's own wait (5/s)
    expect(consumedKeys()).toEqual([
      `api.token.request:ip:${freshIp(remaining)}`,
      `api.token:ip:${freshIp(remaining)}`,
      GLOBAL_KEY,
    ]);
    expect(verifyClientCredentials).toHaveBeenCalledTimes(10 + remaining);
  });

  it("(e) a request over the wide per-IP bucket is refused before its body is read", async () => {
    for (let i = 0; i < REQUEST_CAPACITY; i++) await mint(IP_A, "drkc_other", "x");
    // The strict bucket still let only its 10 through to a credential check.
    expect(verifyClientCredentials).toHaveBeenCalledTimes(10);
    const body = meteredBody(1024, 4);
    expect((await POST(req(IP_A, body.stream))).status).toBe(429);
    expect(body.pulled).toBe(0);
  });
});

/**
 * The Voice UI's server asks for every person who opens a page, so all of them
 * arrive from its one address. Ten page loads in a row used to leave the next
 * person, whoever they were, with an empty page.
 */
describe("the session grant's budget", () => {
  it("gives each signed session its own, whatever server they arrive from", async () => {
    for (let i = 0; i < 40; i++)
      expect((await sessionGrant(IP_A, `tok${i}.good`)).status).toBe(200);

    // None of them touched what the other grants live on: a client behind the
    // same address still has its whole burst, and so has the deployment.
    expect(consumedKeys()).not.toContain(IP_A_KEY);
    expect(consumedKeys()).not.toContain(GLOBAL_KEY);
    for (let i = 0; i < 10; i++) expect((await mint(IP_A)).status).toBe(200);
  });

  it("still limits one session, on every network together, and nobody else's", async () => {
    for (let i = 0; i < 10; i++) {
      expect((await sessionGrant(freshIp(i), "tok.good")).status).toBe(200);
    }
    const res = await sessionGrant(IP_B, "tok.good");
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe("2");
    // Refused before the session is looked up.
    expect(getSessionByCookieValue).toHaveBeenCalledTimes(10);
    expect((await sessionGrant(IP_B, "other.good")).status).toBe(200);
  });

  it("gives an unsigned value nothing: guesses share the strict per-IP bucket", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 15; i++) {
      statuses.push((await sessionGrant(IP_A, `guess${i}.bad`)).status);
    }
    expect(statuses).toEqual([...Array(10).fill(400), ...Array(5).fill(429)]);
    expect(new Set(consumedKeys())).toEqual(new Set([GLOBAL_KEY, IP_A_KEY, IP_A_REQUEST_KEY]));
  });

  it("never writes the session token into a limiter key", async () => {
    await sessionGrant(IP_A, "secret-session-token.good");
    expect(consumedKeys().filter((k) => k.startsWith("api.token.session:"))).toHaveLength(1);
    expect(consumedKeys().some((k) => k.includes("secret-session-token"))).toBe(false);
  });
});
