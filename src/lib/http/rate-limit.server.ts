import "server-only";
import { createHash } from "node:crypto";
import type { NextResponse } from "next/server";
import { adminErrorResponse } from "@/lib/http/errors.server";
import { problemResponse } from "@/lib/http/problem";
import { humanActorFor } from "@/lib/impersonation-attribution.server";
import { rateLimitDenialsTotal } from "@/lib/observability/metrics.server";

/**
 * In-memory token-bucket rate limiter for AUTHENTICATED per-actor limits
 * (Administrator mutations, bulk, export, the v1 per-credential buckets, a
 * signed-in SSO launch, the docs and help image route).
 *
 * Why an in-memory bucket?
 *   - The plan explicitly calls for an in-memory token bucket as the v1
 *     implementation; the store is a module-scoped Map behind
 *     {@link consumeToken}, so call-sites never see the storage layer.
 *   - Mutation endpoints (POST / PATCH / DELETE under
 *     `/api/administrator/*`) are the main consumers; read endpoints
 *     are served unbounded because a single admin opening multiple
 *     grid pages must not be throttled.
 *
 * Threat / contract:
 *   - The limiter MUST NOT be the only authorization check — it is a
 *     UX / abuse guard layered on top of `requireAdminPermission`.
 *   - Keys MUST include the actor identifier so one noisy admin cannot
 *     starve another. Callers compose keys via {@link rateLimitKey}.
 *   - The budget is PER PROCESS: a restart resets every bucket and the
 *     budget is not shared across instances (on Vercel, across lambdas).
 *     That is acceptable for the per-actor limits kept here — an actor
 *     first has to authenticate, so the fan-out an attacker controls is
 *     bounded by the credentials they hold, and the limit is a UX guard on
 *     top of authorization, not the security floor. It is NOT acceptable
 *     for the PRE-AUTH floors (token endpoint, the MCP endpoint, MCP
 *     registration, the CSP sink, invitation acceptance, SSO consume, a
 *     signed-out SSO launch and the per-account sign-in budget of F-55),
 *     where the attacker chooses the fan-out and a per-lambda bucket
 *     multiplies by the instance count (review #98, F-19, F-78): those
 *     consume from the Postgres-backed bucket in
 *     `rate-limit-shared.server.ts` instead. The invariant test
 *     `tests/unit/rate-limit-shared-floors-invariant.test.ts` scans every
 *     call to this module's limiter under `src/` and fails on one keyed on
 *     the client's address, so nothing pre-auth can come back here. See
 *     docs/deployment.md §5 for the topology statement.
 *   - F-64: the admin actions that MAIL someone (the test email, invitation
 *     create and resend) are the one authenticated exception. Each token is
 *     a mail from the platform's domain, spending a provider quota and a
 *     sending reputation every tenant shares, so they take their per-actor
 *     budget from the shared bucket, with a per-recipient cooldown and a
 *     per-org daily budget on top (`admin-mail-budget.server.ts`).
 *   - Deny responses include a `Retry-After` header (seconds) and a
 *     standard error envelope `{ error: "rate_limited", retryAfter }`.
 */
export interface TokenBucket {
  tokens: number;
  lastRefillMs: number;
  capacity: number;
  refillPerSec: number;
}

export interface RateLimitOptions {
  /** Maximum tokens the bucket can hold (the burst budget). */
  capacity: number;
  /** Tokens added per second. Steady-state requests/second cap. */
  refillPerSec: number;
}

/**
 * Result of a rate-limit check. `ok: true` means the caller may
 * proceed; `ok: false` carries the integer seconds until the next
 * retry.
 */
export type RateLimitResult = { ok: true } | { ok: false; retryAfterSeconds: number };

/**
 * Module-scoped Map serving as the in-memory store. Exported via the
 * accessor below for tests; production code only sees
 * {@link consumeToken}.
 */
const buckets = new Map<string, TokenBucket>();

/**
 * Eviction policy (review #223).
 *
 * The previous policy was a FULL O(n) SWEEP of the map on every `consume`
 * once it held more than 1000 entries, with no hard cap: a caller able to
 * mint many distinct keys made every subsequent request — including every
 * other actor's — pay a walk of the whole map, and the map itself could grow
 * without limit between sweeps. That is a self-inflicted amplifier on the
 * path whose entire job is to survive abuse.
 *
 * The replacement is O(1) amortised and hard-bounded:
 *   - `MAX_BUCKETS` is a HARD CAP. A new key inserted at the cap evicts from
 *     the FRONT of the map, which is the least-recently-used entry because
 *     `consume` re-inserts the key it touched (JS Map preserves insertion
 *     order). Evicting a bucket only ever RESTORES a full budget to that key,
 *     never grants more than the configured burst, and the victim of an
 *     eviction is by construction the actor who has been quiet the longest.
 *   - Each consume additionally retires up to `MAX_EVICTIONS_PER_CONSUME`
 *     entries from the front while they are stale (idle long enough to have
 *     refilled to full, so their state carries no information). Bounded work
 *     per call replaces the unbounded sweep; a large idle population drains
 *     over the next few calls instead of in one stall.
 */
const MAX_BUCKETS = 10_000;
const STALE_AFTER_MS = 10 * 60 * 1000;
const MAX_EVICTIONS_PER_CONSUME = 8;

/**
 * Longest key stored verbatim. Anything longer is folded to a fixed-size
 * digest so the map's memory is a function of the ENTRY COUNT alone and a
 * hostile key space cannot inflate it (review #223). SHA-256 (not a cheap
 * 32-bit fold) because two actors sharing a bucket means one can starve the
 * other: the hash must not be collidable on purpose. Real keys — `scope:` +
 * a uuid, an IP, or a credential id — are far below the bound and are stored
 * as-is, so this never changes an existing bucket's identity.
 */
const MAX_KEY_LENGTH = 128;

export function normalizeBucketKey(key: string): string {
  if (key.length <= MAX_KEY_LENGTH) return key;
  // Keep a readable scope prefix for debugging, then the digest of the WHOLE
  // key so distinct long keys stay distinct.
  //
  // CodeQL's `js/insufficient-password-hash` flags this line because the
  // taint tracker follows the RETURN VALUES of `verifyApiKey`,
  // `verifyClientCredentials`, `requireApiAccount` and `requireAdminPermission`
  // here and treats them as password material. They are not: what reaches a
  // limiter key is an identifier — an api_key ROW ID, a public `client_id`, a
  // Better Auth user id, `clientIpKey()`, or the token route's digest of a
  // signed session token — never a secret. The token route is explicit that
  // nothing unverified in the body reaches a limiter key, and no secret is
  // stored, compared or re-derived from this digest: it is only a fixed-size map key, so a
  // deliberately slow KDF would buy nothing and would put a work factor on
  // the hot abuse path. Code scanning does not honour `// codeql[...]`
  // suppression comments, so alert #50 is dismissed as a false positive in
  // the Security tab with this rationale; if this function ever starts
  // digesting real secret material, REOPEN it rather than editing this note.
  return `${key.slice(0, 32)}#${createHash("sha256").update(key).digest("hex")}`;
}

/**
 * Retires up to {@link MAX_EVICTIONS_PER_CONSUME} stale buckets from the
 * front of the map (oldest first). Stops at the first non-stale entry: the
 * front is the least-recently-touched, so everything behind it is fresher.
 */
function retireStaleBuckets(nowMs: number): void {
  let examined = 0;
  for (const [key, bucket] of buckets) {
    if (examined >= MAX_EVICTIONS_PER_CONSUME) return;
    if (nowMs - bucket.lastRefillMs <= STALE_AFTER_MS) return;
    buckets.delete(key);
    examined++;
  }
}

/** Drops the least-recently-used bucket to keep the map at the hard cap. */
function evictLeastRecentlyUsed(): void {
  // `size >= MAX_BUCKETS` guarantees a first entry, so no empty check.
  buckets.delete(buckets.keys().next().value!);
}

/**
 * Test-only: fully reset the in-memory store. Intentionally not part
 * of the public contract — production callers must never need to wipe
 * the limiter mid-process.
 */
export function __resetRateLimitForTests(): void {
  buckets.clear();
}

/**
 * Test-only: the number of live buckets. The whole point of review #223 is
 * that this number is HARD-BOUNDED by {@link MAX_BUCKETS} and that a single
 * `consume` does a bounded amount of eviction work; neither property is
 * observable through {@link consumeToken}'s token budgets alone, so the store
 * has to be measurable for the eviction policy to be pinned by a test at all.
 */
export function __rateLimitBucketCountForTests(): number {
  return buckets.size;
}

/**
 * Test-only: the live bucket keys in least-recently-used-first order. Lets a
 * test assert WHICH entries a flood evicted (the idle ones, from the front)
 * and that no stored key exceeds the length bound — the memory half of
 * review #223, which token budgets cannot show either.
 */
export function __rateLimitBucketKeysForTests(): string[] {
  return [...buckets.keys()];
}

/** Test-only: the eviction constants the tests above assert against. */
export const __RATE_LIMIT_EVICTION_CONSTANTS_FOR_TESTS = {
  MAX_BUCKETS,
  STALE_AFTER_MS,
  MAX_EVICTIONS_PER_CONSUME,
  MAX_KEY_LENGTH,
} as const;

/**
 * Refills `bucket` based on wall-clock time elapsed since the last
 * refill, then attempts to consume one token. Returns the structured
 * result; the caller is responsible for translating a deny into an
 * HTTP response.
 *
 * The refill is computed against a configurable `now` so tests can
 * advance time deterministically without faking the global Date.
 */
export function consumeToken(
  rawKey: string,
  options: RateLimitOptions,
  nowMs: number = Date.now(),
): RateLimitResult {
  const key = normalizeBucketKey(rawKey);
  retireStaleBuckets(nowMs);
  const existing = buckets.get(key);
  if (!existing && buckets.size >= MAX_BUCKETS) {
    evictLeastRecentlyUsed();
  }
  const bucket: TokenBucket = existing ?? {
    tokens: options.capacity,
    lastRefillMs: nowMs,
    capacity: options.capacity,
    refillPerSec: options.refillPerSec,
  };
  // Re-insert on every touch so map order stays least-recently-used first
  // (a plain `set` on an existing key would leave it where it was).
  buckets.delete(key);

  // Allow callers to lower / raise the limit between requests
  // (e.g. different endpoints sharing one key). Re-set the per-bucket
  // capacity / refill on every call so the most recent caller wins.
  bucket.capacity = options.capacity;
  bucket.refillPerSec = options.refillPerSec;

  const elapsedSec = Math.max(0, (nowMs - bucket.lastRefillMs) / 1000);
  const refilled = Math.min(bucket.capacity, bucket.tokens + elapsedSec * bucket.refillPerSec);
  bucket.tokens = refilled;
  bucket.lastRefillMs = nowMs;

  if (bucket.tokens >= 1) {
    bucket.tokens -= 1;
    buckets.set(key, bucket);
    return { ok: true };
  }

  buckets.set(key, bucket);
  // Time (seconds) until one full token is available.
  const tokensNeeded = 1 - bucket.tokens;
  const retryAfterSeconds = Math.max(
    1,
    Math.ceil(tokensNeeded / Math.max(bucket.refillPerSec, 1e-9)),
  );
  return { ok: false, retryAfterSeconds };
}

/**
 * Composes a rate-limit key. Always namespace by `scope` so different
 * endpoints do not collide in the shared map.
 */
export function rateLimitKey(scope: string, actorId: string): string {
  return `${scope}:${actorId}`;
}

/**
 * Default budget for per-actor mutations: a 30-token burst with a 1
 * token/sec steady refill. Picked so a normal admin clicking through
 * the UI is unaffected, while a script firing hundreds of mutations
 * per minute is throttled.
 */
export const DEFAULT_ADMIN_MUTATION_LIMIT: RateLimitOptions = {
  capacity: 30,
  refillPerSec: 1,
};

/**
 * Default budget for bulk endpoints. Tighter than the per-mutation
 * limit because a single bulk request can already touch up to 500
 * rows.
 */
export const DEFAULT_ADMIN_BULK_LIMIT: RateLimitOptions = {
  capacity: 6,
  refillPerSec: 0.2, // ≈ 1 / 5s
};

/**
 * Default budget for CSV export. Exports are heavy (up to 100k rows)
 * so we keep a low burst and a slow refill.
 */
export const DEFAULT_ADMIN_EXPORT_LIMIT: RateLimitOptions = {
  capacity: 3,
  refillPerSec: 0.05, // ≈ 1 / 20s
};

/**
 * SSO handoff budgets (review #16). Both routes were previously unthrottled.
 * Only a failure after the handoff token verified, or with a session, writes an
 * append-only `app_audit_events` row; a pre-authentication refusal is logged
 * and counted instead (F-15).
 *
 * `/api/sso/launch` is keyed per PRINCIPAL, so one noisy user cannot starve
 * the rest of a NAT. A real user launches one handoff per app tile click, so
 * the mutation tier (30 burst, 1/s) is generous. The two branches keep that
 * budget in different stores (F-19). A signed-in launch is keyed on the
 * session user id and stays in this in-memory bucket: the caller holds a
 * session, so the fan-out is bounded by the sessions it holds. A signed-out
 * launch is keyed on the trusted client IP, which the caller chooses, so its
 * budget comes from the SHARED bucket.
 */
export const DEFAULT_SSO_LAUNCH_LIMIT: RateLimitOptions = {
  capacity: 30,
  refillPerSec: 1,
};

/**
 * `/api/sso/consume` has no principal until the token verifies, so it is
 * keyed per trusted client IP. A legitimate handoff is one GET + one POST;
 * many users may sit behind one egress IP, so the burst matches the
 * mutation tier rather than the tighter bulk/export tiers. Both methods take
 * it from the SHARED bucket (F-19): kept in this per-process store, a
 * garbage-token flood spread over N warm instances got N times this budget
 * per IP.
 *
 * The SSO pre-auth paths (consume, and a signed-out launch) deliberately have
 * no deployment-wide floor, unlike the token endpoint. Such a floor answers
 * before the token is verified, so it would refuse genuine handoffs exactly
 * like garbage ones, and a few dozen sources each sending at the per-IP rate
 * could hold it at zero, locking every user out of SSO. It would protect
 * little: after F-15 a refused request costs only a signature verify and a
 * log line.
 */
export const DEFAULT_SSO_CONSUME_LIMIT: RateLimitOptions = {
  capacity: 30,
  refillPerSec: 1,
};

/**
 * The docs and help viewers' image route (`/api/<space>/asset`), per session
 * user (I-06). A read, unlike the tiers above, so looser: the densest page
 * embeds four images and the browser keeps each for five minutes, so a person
 * reading at any pace stays far inside it, while a loop pulling files off the
 * disk is held to two a second. Its design document promised this limit; the
 * route never had one.
 */
export const DEFAULT_DOCS_ASSET_LIMIT: RateLimitOptions = {
  capacity: 60,
  refillPerSec: 2,
};

/**
 * Budget for the DENIAL AUDIT, not for traffic. A sustained flood of 429s must
 * not amplify into unbounded `app_audit_events` rows, so each denied actor is
 * audited at most ≈once per minute per scope — enough to know "actor X tripped
 * the limit on scope Y" for forensics, without write-amplifying the attack.
 */
const DENIAL_AUDIT_LIMIT: RateLimitOptions = {
  capacity: 1,
  refillPerSec: 1 / 60,
};

/**
 * Whether a denial of `actorId` on `scope` should be written to the audit log
 * now: at most ≈once a minute per (scope, actor), from the
 * {@link DENIAL_AUDIT_LIMIT} bucket. The caller still refuses every request;
 * only the ROW is sampled. It gates the rate-limit denial audit below and the
 * navigation menus' `navigation.menu.denied` row (F-105), which a signed-in
 * but blocked or pending session could otherwise write on every GET.
 */
export function shouldAuditDenial(scope: string, actorId: string, nowMs?: number): boolean {
  return consumeToken(
    rateLimitKey("ratelimit.audit", `${scope}:${actorId}`),
    DENIAL_AUDIT_LIMIT,
    nowMs,
  ).ok;
}

/**
 * Convenience for route handlers: enforces a rate limit and returns
 * either `null` (allow — keep going) or a ready-to-return
 * `NextResponse` (deny). Adds the `Retry-After` header on deny.
 *
 * Signature: `(scope, actorId, options?, request?, requestId?, nowMs?)`.
 * Passing `request` + `requestId` makes the 429 correlate with the
 * request's `x-request-id` / audit rows (the same correlation id the
 * caller's `guard` carries); `nowMs` is test-only and stays last so
 * production callers never need to pass it.
 *
 * F-07: on an impersonated request, a bucket keyed on the borrowed identity
 * (`guard.betterAuthUserId`, which is what every caller passes) is charged to
 * the HUMAN behind the session instead. Otherwise an admin who impersonates
 * several users gets a fresh budget per borrowed identity, and spends the
 * target's own budget while doing it. Decided here from the request, so no
 * call site has to know it is running under impersonation.
 */
export function enforceRateLimit(
  scope: string,
  actorId: string,
  options: RateLimitOptions = DEFAULT_ADMIN_MUTATION_LIMIT,
  request?: { headers: Headers },
  requestId?: string,
  nowMs?: number,
): NextResponse | null {
  const bucketActor = humanActorFor(actorId, request);
  const result = consumeToken(rateLimitKey(scope, bucketActor), options, nowMs);
  if (result.ok) return null;
  return rateLimitDeniedResponse(scope, bucketActor, result, request, requestId, nowMs);
}

/**
 * The deny side of {@link enforceRateLimit}, shared with the Postgres-backed
 * `enforceSharedRateLimit` (review #98) so both paths count, audit and
 * answer a denial identically: the metrics counter, the flood-gated denial
 * audit, and the 429 envelope with `Retry-After`. The denial-audit gate
 * deliberately stays IN-PROCESS even for shared buckets — it bounds audit
 * write amplification per instance, which is the property that matters,
 * and a DB round trip to decide whether to audit a 429 would be a second
 * write-amplifier.
 */
export function rateLimitDeniedResponse(
  scope: string,
  actorId: string,
  result: Extract<RateLimitResult, { ok: false }>,
  request?: { headers: Headers },
  requestId?: string,
  nowMs?: number,
): NextResponse {
  const retryAfter = recordRateLimitDenial(scope, result);

  // Flood-safe denial audit (P3-9): record that an actor tripped the limit, but
  // gate the write through its OWN very-low-rate bucket (DENIAL_AUDIT_LIMIT) so
  // a sustained 429 flood can't amplify into unbounded audit rows. `auditEvent`
  // is lazy-imported (keeps `audit.server` → `db` out of this module's static
  // graph — the edge-adjacent CSP sink imports this file) and fire-and-forget
  // so it never blocks or fails the 429.
  if (shouldAuditDenial(scope, actorId, nowMs)) {
    const isUserId = !actorId.startsWith("ip:") && actorId !== "anon";
    void import("@/lib/audit.server")
      .then(({ auditEvent }) =>
        auditEvent({
          eventType: "administrator.rate_limited",
          outcome: "denied",
          actorBetterAuthUserId: isUserId ? actorId : null,
          // F-32: a platform row. The bucket and this sample are keyed on
          // (scope, actor), not on a tenant: one actor's budget spans every org
          // they act in, and the once-a-minute sample records whichever denial
          // came first, so no single org's auditors could get a complete
          // picture. The IP-keyed pre-auth floors that reach here have no
          // verified caller at all (F-15).
          organizationId: null,
          request,
          requestId,
          reason: scope,
          metadata: { scope, actor: actorId, retryAfterSeconds: result.retryAfterSeconds },
        }),
      )
      .catch(() => {
        /* best-effort: a denial audit must never break the 429 path */
      });
  }

  return adminErrorResponse("rate_limited", 429, request, {
    requestId,
    extra: { retryAfter: result.retryAfterSeconds },
    headers: retryAfter,
  });
}

/**
 * F-130: what every 429 does, whatever shape its surface answers in. It counts
 * the denial for `devresponsekit_rate_limit_denials_total{scope}` (every one:
 * a cheap in-memory counter, unlike the sampled audit, #52) and returns the
 * `Retry-After` header carrying the refusing bucket's own wait.
 *
 * The 429s used to be built in six places, each counting (or not) on its own:
 * the v1 mutation limiter, the three `/api/v1/me/api-keys` routes and MCP
 * registration answered unseen, so the documented abuse signal stayed flat
 * under a flood of them, and the key routes sent a guessed `Retry-After: 2`. Each surface now renders its one
 * shape through this: the admin envelope ({@link rateLimitDeniedResponse}),
 * the v1 problem ({@link rateLimitedProblemResponse}) and the MCP transport's
 * JSON-RPC error and registration's RFC 7591 error, whose protocol bodies
 * are built in their routes. tests/unit/rate-limit-denial-invariant.test.ts
 * fails a route file that answers a 429 any other way.
 */
export function recordRateLimitDenial(
  scope: string,
  result: Extract<RateLimitResult, { ok: false }>,
): { "Retry-After": string } {
  rateLimitDenialsTotal.inc({ scope });
  return { "Retry-After": String(result.retryAfterSeconds) };
}

/**
 * The `/api/v1` 429 (F-130): a problem+json `rate_limited` whose `retryAfter`
 * member and `Retry-After` header are the bucket's own wait, counted like
 * every other denial. It writes no audit row: a v1 or MCP 429 is not audited
 * (F-76, docs/design-api-keys-and-tokens.md §10.3), where the admin surface
 * samples one per actor and scope ({@link rateLimitDeniedResponse}).
 */
export function rateLimitedProblemResponse(
  scope: string,
  result: Extract<RateLimitResult, { ok: false }>,
  request: { headers: Headers },
  options: { requestId?: string; headers?: Record<string, string> } = {},
): NextResponse {
  return problemResponse("rate_limited", 429, request, {
    requestId: options.requestId,
    extra: { retryAfter: result.retryAfterSeconds },
    headers: { ...options.headers, ...recordRateLimitDenial(scope, result) },
  });
}
