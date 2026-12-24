import { z } from "zod";
import { invalidOriginSuffixes, splitOriginSuffixList } from "@/lib/admin/origin-suffixes";
import { isSameIdentifier } from "@/lib/api-auth/resources";
import { parseClientIpSource } from "@/lib/client-ip-source";
import { DEFAULT_SSO_SESSION_LIFETIME_HOURS } from "@/lib/session-lifetime";
import { DEFAULT_IDLE_IN_TX_TIMEOUT_MS, DEFAULT_STATEMENT_TIMEOUT_MS } from "@/db/session-defaults";
import {
  cookieDomainProblem,
  ed25519PrivateJwkProblem,
  emailFromProblem,
  httpOriginProblem,
  mailgunFromAlignmentProblem,
  splitEnvList,
} from "@/lib/env-validators";
import {
  parseOAuthProviderClientHosts,
  parseOAuthProviderResources,
} from "@/lib/oauth-provider/config";

/**
 * Server-side environment variable schema.
 *
 * {@link getServerEnv} parses and caches it on first call. On a running Node
 * server that first call is at boot: `register()` in `src/instrumentation.ts`
 * calls it before anything else, so an invalid variable stops the server from
 * starting, and `/api/health/ready` re-checks it (F-26). Before F-26 the first
 * call was whichever module needed a value first (auth.ts on the first
 * authenticated request), so a misconfigured instance started, passed its
 * health checks and then answered 500. `next build` never fails here: it
 * parses placeholders instead (`isBuildPhase` below). Public (NEXT_PUBLIC_*)
 * values are intentionally accessed via `process.env` directly elsewhere
 * because Next.js inlines them at build time.
 *
 * This module intentionally does NOT import the `server-only` sentinel:
 * it must stay importable from `tsx` scripts (migrations, seeds) where
 * that package cannot resolve. The runtime guard below provides the
 * equivalent protection against accidental client-side use.
 */
if (typeof window !== "undefined") {
  throw new Error("env.ts must never be imported from client-side code");
}
/**
 * The obvious signing-secret placeholders shipped in `.env.example`. A
 * deployment that copies the example file without replacing them must fail
 * closed in production rather than boot on a publicly-known secret. (audit #12)
 */
const EXAMPLE_SECRET_PLACEHOLDERS: ReadonlySet<string> = new Set([
  "replace-with-strong-random-secret",
]);

/**
 * `EMAIL_FROM` when unset: fine for the outbox-only mode (no `EMAIL_PROVIDER`),
 * a sender no provider accepts otherwise, which production refuses (F-27).
 */
const DEFAULT_EMAIL_FROM = "DevResponse <no-reply@localhost>";

/**
 * An OPTIONAL Ed25519 private JWK (JSON string). Unset or empty ⇒ `undefined`;
 * when a value IS present its SHAPE is checked here (`ed25519PrivateJwkProblem`:
 * kty OKP / crv Ed25519, and `x` and `d` each 32 bytes of unpadded base64url),
 * so a truncated, corrupted or wrong-type key fails here rather than on the
 * first SSO launch (review #5) or the first token mint / JWKS request. It used
 * to check the member names only, so a key that could not be imported booted
 * and then turned every machine-API token into a 401 (F-22, review #50).
 * Whether `x` is `d`'s public half takes an import, which this Edge-reachable
 * module cannot do: the Node boot hook does it
 * (`src/lib/env-signing-keys.server.ts`, called from `register()`).
 */
function optionalEd25519PrivateJwk() {
  return z
    .string()
    .optional()
    .transform((value) => (value ? value : undefined))
    .superRefine((value, ctx) => {
      if (value === undefined) return;
      const problem = ed25519PrivateJwkProblem(value);
      if (problem) ctx.addIssue({ code: "custom", message: problem });
    });
}

/**
 * An OPTIONAL string where an empty value means unset, so an `X=` line in a
 * `.env` file does not reach the origin rules below as `""`.
 */
function optionalNonEmpty() {
  return z
    .string()
    .optional()
    .transform((value) => (value ? value : undefined));
}

/**
 * An OPTIONAL operator-chosen shared secret (cron / scrape tokens). Unset or
 * empty ⇒ `undefined`, so the consuming route keeps failing closed; when a
 * value IS present it must be at least {@link OPERATOR_SECRET_MIN_LENGTH}
 * chars — a short guessable token must fail at boot, not be accepted
 * silently (review #92/#222).
 */
const OPERATOR_SECRET_MIN_LENGTH = 32;
function operatorSecret(name: string) {
  return z
    .string()
    .optional()
    .transform((value) => (value ? value : undefined))
    .refine((value) => value === undefined || value.length >= OPERATOR_SECRET_MIN_LENGTH, {
      message: `${name} must be at least ${OPERATOR_SECRET_MIN_LENGTH} chars when set`,
    });
}

/**
 * An OPTIONAL positive integer that its module reads at load through
 * {@link intFromEnv} with the same `fallback` (F-109). A blank value means
 * unset, exactly as intFromEnv reads it; any other value that is not a positive
 * integer (`10s`, `-1`, `2.5`, `0`) fails at boot, where intFromEnv alone would
 * quietly fall back to the default.
 */
function positiveIntWithDefault(fallback: number) {
  return z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.coerce.number().int().positive().default(fallback),
  );
}

const serverEnvSchema = z
  .object({
    NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
    BETTER_AUTH_SECRET: z.string().min(32, "BETTER_AUTH_SECRET must be at least 32 chars"),
    /**
     * The app's public origin. `z.url()` accepted any scheme (`httsp://`),
     * so the http(s)-origin rule is in `superRefine` below, where NODE_ENV
     * is known (https in production unless loopback, F-22).
     */
    BETTER_AUTH_URL: z.string().min(1),
    DATABASE_URL: z.string().min(1),
    DATABASE_TEST_URL: z.string().optional(),
    /**
     * Schema every table is deployed into (app tables + Better Auth tables).
     * Applied at the connection level via `search_path` (see
     * `src/db/schema-config.ts`). Must be a plain SQL identifier — it is
     * interpolated into DDL. Default `auth`; set a different value per
     * deployment to keep their tables apart. It is not a security boundary:
     * a search_path grants nothing, so isolating deployments takes a Postgres
     * role each; a separate database under the same role is no boundary
     * (F-24).
     */
    DB_SCHEMA: z
      .string()
      .regex(/^[a-z_][a-z0-9_]*$/i, "DB_SCHEMA must be a plain SQL identifier")
      .default("auth"),
    /**
     * PostgreSQL RUNTIME-pool sizing + timeouts (src/db/database.ts). Coerced
     * and bounded here so a non-numeric value fails fast at boot instead of
     * silently becoming `NaN` and being handed to `pg` (P2-12). database.ts
     * also reads them defensively via {@link intFromEnv} — it is imported by
     * env-poor cron scripts (outbox:drain, db:prune) that must NOT require the
     * full schema — with the SAME defaults. Keep the two in sync. The two
     * session ceilings come from src/db/session-defaults.ts, which the runtime
     * login's role defaults read too (DEP3).
     */
    PGPOOL_MAX: z.coerce.number().int().positive().default(10),
    PG_CONNECT_TIMEOUT_MS: z.coerce.number().int().positive().default(5000),
    PG_STATEMENT_TIMEOUT_MS: z.coerce
      .number()
      .int()
      .positive()
      .default(DEFAULT_STATEMENT_TIMEOUT_MS),
    PG_IDLE_IN_TX_TIMEOUT_MS: z.coerce
      .number()
      .int()
      .positive()
      .default(DEFAULT_IDLE_IN_TX_TIMEOUT_MS),
    /**
     * The graceful-shutdown watchdog budget in ms (`src/lib/shutdown.server.ts`)
     * and the row cap of one administrator CSV export
     * (`src/app/api/administrator/export/[resource]/route.ts`). Both modules
     * read them at load through {@link intFromEnv} with these defaults; keep
     * the two in sync. They used to be read with a raw `Number()` and declared
     * nowhere (F-109): `SHUTDOWN_TIMEOUT_MS=10s` armed a 1 ms watchdog that
     * ended the pool while Next was still draining, and a negative
     * `ADMIN_EXPORT_MAX_ROWS` became a negative LIMIT that failed every export.
     */
    SHUTDOWN_TIMEOUT_MS: positiveIntWithDefault(10_000),
    ADMIN_EXPORT_MAX_ROWS: positiveIntWithDefault(100_000),
    /**
     * Opt-in ("1"/"true") fail-fast on `uncaughtException` (review #23). Next
     * 16 treats both `uncaughtException` and `unhandledRejection` as
     * non-fatal, so by default the D5 handlers (src/lib/process-errors.server.ts)
     * only log + capture. Set this to have an uncaught exception exit 1 after
     * the capture so the orchestrator restarts the worker; an unhandled
     * rejection never exits regardless. The handler reads `process.env`
     * directly with the same rule — keep the two in sync.
     */
    PROCESS_FATAL_ON_UNCAUGHT: z
      .string()
      .optional()
      .transform((value) => value === "1" || value === "true"),
    /**
     * Trusted reverse-proxy hop count for client-IP extraction (P2-4): the
     * (count)-th `X-Forwarded-For` entry from the right is the IP the trusted
     * edge observed. Must be >= 1. Read via {@link intFromEnv} in
     * forwarded-hops.ts. For the client IP it is used only when
     * CLIENT_IP_SOURCE is `xff`; the request-id chain check reads it whatever
     * the source.
     */
    TRUSTED_PROXY_COUNT: z.coerce.number().int().min(1).default(1),
    /**
     * Where the trusted client IP comes from (F-17): `xff` (default: the
     * TRUSTED_PROXY_COUNT model above), `x-real-ip`, or one header name such as
     * `cf-connecting-ip`. A header source is read ALONE — X-Forwarded-For is
     * ignored — so a deployment whose edge only sets X-Real-IP (or a CDN
     * header) no longer trusts the client's own X-Forwarded-For. Validated in
     * `superRefine` below with the same parser the runtime uses
     * (`src/lib/client-ip-source.ts`), which reads `process.env` directly and
     * fails closed on a value this check would refuse.
     */
    CLIENT_IP_SOURCE: z.string().optional(),
    GOOGLE_CLIENT_ID: z.string().optional().default(""),
    GOOGLE_CLIENT_SECRET: z.string().optional().default(""),
    MICROSOFT_CLIENT_ID: z.string().optional().default(""),
    MICROSOFT_CLIENT_SECRET: z.string().optional().default(""),
    GITHUB_CLIENT_ID: z.string().optional().default(""),
    GITHUB_CLIENT_SECRET: z.string().optional().default(""),
    /**
     * The handoff issuer's ORIGIN URL (`iss` claim). Consumers fetch the
     * issuer's public keys from `${SSO_HANDOFF_ISSUER}/api/sso/jwks.json`, so
     * it must be a URL — the primary's own origin. Required on every
     * deployment (the consume route is mounted everywhere), and since F-22 it
     * must be an http(s) origin written EXACTLY (no trailing slash, https in
     * production unless loopback): the issuer stamps it into every token and
     * each satellite compares `iss` to its own copy character for character.
     * Checked in `superRefine` below. A non-URL placeholder is no longer
     * accepted; a deployment without SSO sets its own BETTER_AUTH_URL here.
     */
    SSO_HANDOFF_ISSUER: z.string().min(1),
    SSO_HANDOFF_AUDIENCE_PREFIX: z.string().min(1),
    /**
     * OPTIONAL Ed25519 private JWK that SIGNS handoff tokens (review #5 —
     * replaces the fleet-wide symmetric `SSO_HANDOFF_JWT_SECRET`). Only the
     * ISSUER (the primary) sets it; consumers verify against the issuer's
     * published JWKS and hold no signing material. Unset ⇒ this deployment
     * cannot launch handoffs (`/api/sso/launch` → 503) but still consumes.
     */
    SSO_HANDOFF_PRIVATE_KEY: optionalEd25519PrivateJwk(),
    /** Optional fixed `kid` for the handoff key (default: the JWK thumbprint). */
    SSO_HANDOFF_KID: z.string().optional(),
    /**
     * OPTIONAL previous handoff signing key kept during a rotation overlap:
     * its PUBLIC half stays in the JWKS (and the self-issuer verifier) so
     * tokens minted just before the rotation still verify until they expire
     * (≤60s). Set the new key as SSO_HANDOFF_PRIVATE_KEY, move the old one
     * here, and remove it once the window has passed.
     */
    SSO_HANDOFF_PREVIOUS_PRIVATE_KEY: optionalEd25519PrivateJwk(),
    /** Only needed if the previous key was published under a pinned SSO_HANDOFF_KID. */
    SSO_HANDOFF_PREVIOUS_KID: z.string().optional(),
    SSO_HANDOFF_TTL_SECONDS: z.coerce.number().int().positive().max(300).default(60),
    /**
     * Identifier of THIS deployment when consuming SSO handoffs. Required (not
     * optional): the consume endpoint computes the expected audience as
     * `${SSO_HANDOFF_AUDIENCE_PREFIX}:${SSO_HANDOFF_APPLICATION_ID}`, so a
     * deployment that sets the (already-required) prefix but omits the app id
     * would 500 on its FIRST handoff instead of failing at boot (P3-6). The
     * shell mounts /api/sso/consume on every instance, so this pairs with the
     * other required SSO_HANDOFF_* vars.
     */
    SSO_HANDOFF_APPLICATION_ID: z.string().min(1),
    /**
     * Comma-separated registrable-domain suffixes an enterprise-app origin may
     * sit under to be a valid SSO handoff target (e.g. `devresponse.com`).
     * Parsed by `allowedOriginSuffixes()`. Each entry must carry at least one
     * label beyond its public suffix — a bare TLD or PSL entry (`com`,
     * `co.uk`, `github.io`) fails boot in `superRefine` below, because it
     * would let an org admin register a token-harvesting origin (review #14).
     * Unset in production ⇒ registration fails closed (warned at boot).
     */
    SSO_ALLOWED_ORIGIN_SUFFIXES: z.string().optional(),
    /**
     * Comma-separated list of additional trusted origins shared by Better
     * Auth's `trustedOrigins` and the administrator origin guard. Each entry
     * must be an http(s) origin (https in production unless loopback, F-22):
     * `trustedOrigins` used to reduce `httsp://x/path` to `httsp://x` and
     * trust that.
     */
    ADMIN_TRUSTED_ORIGINS: z.string().optional(),
    /**
     * Parent domain for the Better Auth session cookie (e.g.
     * `.devresponse.com`). Unset (the default) keeps the cookie host-only —
     * the safe per-app isolation posture. Set it ONLY for the shared-`auth`-
     * schema satellite model (Option C, docs/integration-satellite-apps.md):
     * the primary and every co-trusted satellite must then share the SAME
     * value so one session cookie spans the fleet. Never set it on a
     * deployment whose subdomains are not all first-party and co-trusted:
     * the browser sends the cookie to every host under the domain, so an A/B
     * handoff satellite there receives it too and is no longer contained
     * (F-24).
     *
     * When set it must cover BETTER_AUTH_URL's host and be a registrable
     * domain, written as `example.com` or `.example.com` (F-22, `superRefine`
     * below). A browser silently drops a cookie that fails any of these, so a
     * typo such as `.devresponse.com` on demo.devresponse.ca, or an FQDN
     * trailing dot, used to boot cleanly and sign nobody in. The value is not
     * normalised: auth.ts passes it to Better Auth, and on to the browser,
     * exactly as written.
     */
    COOKIE_DOMAIN: z.string().optional(),
    /**
     * OPTIONAL absolute session lifetime in HOURS (review #200, ASVS V3
     * "absolute timeout"). Better Auth's session is ROLLING — an active
     * session refreshes forever — so without this a stolen cookie that keeps
     * being used never ages out.
     *
     * UNSET IS THE DEFAULT AND MEANS "NO ABSOLUTE CAP", which is exactly the
     * behaviour that shipped before the knob existed; setting it is an
     * opt-in policy change. When set, `getCurrentSession()` refuses any
     * session created more than this many hours ago (and revokes the row), and
     * so does every Better Auth `/api/auth/*` endpoint but `/sign-out`, with a
     * 401 (F-54), so the user must sign in again; the ones that serve a
     * signed-out caller (sign-in, emailed links) revoke it and proceed signed
     * out. Typical values: 168 (7 days) to 336 (14).
     */
    SESSION_ABSOLUTE_LIFETIME_HOURS: z.coerce.number().int().positive().max(8760).optional(),
    /**
     * Lifetime in HOURS of a session an SSO handoff opens on this deployment
     * as a consumer, measured from the handoff, however active (F-82). Unlike
     * SESSION_ABSOLUTE_LIFETIME_HOURS it always applies: 8 by default, the lag
     * the satellite docs promise between a block or an app being disabled on
     * the primary and the satellite noticing (the next launch re-checks both).
     * The handoff session used to roll forever. Enforced with the other bounds
     * by `isSessionPastLifetime` (`src/lib/session-lifetime.ts`); sessions
     * that did not come from a handoff are not affected.
     */
    SSO_SESSION_LIFETIME_HOURS: z.coerce
      .number()
      .int()
      .positive()
      .max(8760)
      .default(DEFAULT_SSO_SESSION_LIFETIME_HOURS),
    /**
     * Outbound email delivery provider. Unset = no delivery: every email
     * is still rendered and recorded in `app_outbox` with status `logged`
     * (specs.md §35), which is the right mode for local dev and CI.
     */
    EMAIL_PROVIDER: z.enum(["resend", "mailgun"]).optional(),
    /**
     * From header for outbound email, e.g. `App <no-reply@example.com>`. The
     * `@localhost` default only suits the outbox-only mode: in production with
     * `EMAIL_PROVIDER` set it must be a real sender on a public domain (and,
     * for Mailgun, on MAILGUN_DOMAIN's domain), checked in `superRefine`
     * below (F-27).
     */
    EMAIL_FROM: z.string().default(DEFAULT_EMAIL_FROM),
    RESEND_API_KEY: z.string().optional(),
    MAILGUN_API_KEY: z.string().optional(),
    MAILGUN_DOMAIN: z.string().optional(),
    /**
     * Override for the EU region: https://api.eu.mailgun.net. An http(s)
     * origin (F-22, `superRefine` below): the API key is sent to it.
     */
    MAILGUN_BASE_URL: z.string().default("https://api.mailgun.net"),
    /**
     * Shared secret the scheduler presents (`Authorization: Bearer …`) to
     * `GET /api/internal/outbox-drain`. OPTIONAL — the route FAILS CLOSED
     * (401) when unset — but when set it must be a real secret: at least 32
     * chars, so a one-character value cannot silently enable the endpoint
     * (review #92). An empty string is treated as unset. Read through
     * {@link getServerEnv} by the route so the check actually bites.
     */
    CRON_SECRET: operatorSecret("CRON_SECRET"),
    /**
     * Bearer token gating the Prometheus scrape endpoint `GET /api/metrics`.
     * Same contract as CRON_SECRET: optional, fails closed when unset, at
     * least 32 chars when set, empty string = unset (review #222).
     */
    METRICS_TOKEN: operatorSecret("METRICS_TOKEN"),
    /**
     * Test-only escape hatch ("1"/"true"): disables Better Auth's built-in
     * rate limiter, which production mode applies to sensitive endpoints
     * (e.g. /sign-in/email at 3 req / 10 s per IP), and with it the
     * per-account sign-in budget (F-55). Browser suites sign in far faster
     * than that from one IP against `next start`, so the CI browser job sets
     * it. Never set on a real deployment.
     */
    AUTH_RATE_LIMIT_DISABLED: z
      .string()
      .optional()
      .transform((value) => value === "1" || value === "true"),
    /* ----------------------------------------------------------------- */
    /*  Machine credentials (design docs/design-api-keys-and-tokens.md)  */
    /* ----------------------------------------------------------------- */
    /** Master switch for the API-key credential path. */
    API_KEYS_ENABLED: z
      .string()
      .optional()
      .transform((value) => value === "1" || value === "true"),
    /** Stamped into the key prefix: `drk_<tag>_…`. */
    API_KEY_ENV_TAG: z.enum(["live", "test"]).default("live"),
    /**
     * Default key lifetime in days; unset = no default expiry (UI warns).
     *
     * Review #202 asks for this to DEFAULT to e.g. 365 so keys expire out of
     * the box. That is deliberately NOT done here: flipping it would silently
     * give every already-deployed instance's next minted key an expiry its
     * operator never chose, and the callers
     * (`src/app/api/v1/me/api-keys/route.ts`,
     * `src/app/api/administrator/api-keys/route.ts`) treat "omitted" as
     * "non-expiring", so there is no way to opt back out without an API
     * change too. The knob is the config-preserving half of the finding —
     * #202 is recorded as knowingly deferred, and setting it is an operator
     * step (see docs/api-security.md §3, "Set an expiry"). Revisit as a
     * breaking change with
     * an explicit `expiresInDays: null` opt-out.
     */
    API_KEY_DEFAULT_TTL_DAYS: z.coerce.number().int().positive().optional(),
    /**
     * Minimum seconds between two `last_used_at` stamps for the SAME API key
     * (review #201). Every authenticated API-key request used to issue an
     * UPDATE — a write per read, one dead tuple per request. The stamp is
     * telemetry, so it is throttled: in-process per key (skipping the round
     * trip entirely) and again in the UPDATE's own WHERE clause (so a
     * multi-instance deployment cannot write more often than this either).
     * "Last used" therefore has this much granularity, which is the point.
     */
    API_KEY_USAGE_TOUCH_INTERVAL_SECONDS: z.coerce.number().int().min(0).max(86400).default(60),
    /** Master switch for JWT access tokens + JWKS. */
    API_JWT_ENABLED: z
      .string()
      .optional()
      .transform((value) => value === "1" || value === "true"),
    /**
     * JWT `iss`; defaults to BETTER_AUTH_URL when unset (an empty value is
     * unset). When set it must be an http(s) origin written exactly, with no
     * trailing slash (F-22, `superRefine` below): it is stamped into every
     * token and verifiers compare it as an exact string.
     */
    API_JWT_ISSUER: optionalNonEmpty(),
    /** JWT `aud`. */
    API_JWT_AUDIENCE: z.string().default("devresponse-api"),
    /**
     * Ed25519 private key as a JSON-encoded JWK (contains `d`). Shape-checked
     * here and imported at Node boot when set (F-22); an empty value is unset.
     */
    API_JWT_PRIVATE_KEY: optionalEd25519PrivateJwk(),
    /** Optional explicit key id; defaults to the JWK thumbprint. */
    API_JWT_KID: z.string().optional(),
    /**
     * OPTIONAL previous signing key (the prior API_JWT_PRIVATE_KEY) kept during
     * a rotation overlap: its PUBLIC half is published in JWKS and accepted by
     * verifyAccessToken, so tokens minted BEFORE the rotation keep verifying
     * until they expire (≤ API_JWT_ACCESS_TTL_SECONDS). Remove once that window
     * drains (P3-7). Never used to mint. To rotate with zero downtime: move the
     * old key here, set the new key as API_JWT_PRIVATE_KEY. Shape-checked here
     * and imported at Node boot when set (F-22): a bad previous key breaks the
     * WHOLE key set, so it used to turn every JWT (current-key ones included)
     * into a 401.
     */
    API_JWT_PREVIOUS_PRIVATE_KEY: optionalEd25519PrivateJwk(),
    /**
     * The previous key's `kid`, ONLY needed when the deployment pins a fixed
     * API_JWT_KID (otherwise the JWK thumbprint is used and matches automatically).
     */
    API_JWT_PREVIOUS_KID: z.string().optional(),
    /** Access-token lifetime in seconds (≤ 1 hour). */
    API_JWT_ACCESS_TTL_SECONDS: z.coerce.number().int().positive().max(3600).default(900),
    /* ----------------------------------------------------------------- */
    /*  DevResponse Voice (ADR-0003, docs/contracts/voice/kit-token.json) */
    /* ----------------------------------------------------------------- */
    /**
     * The kit ID of the operator's own organization (DevResponse's), the one
     * organization where the Voice operator keys (`voice.ops.read`,
     * `voice.ops.manage`) may be held and minted. Voice is configured with the
     * same value as its own `VOICE_OPERATOR_ORG_ID`. Unset: no role may carry
     * the keys and no token carries them. Never inferred from the data (the
     * platform organization or the default one), because Voice refuses every
     * token that carries an operator key for any other organization.
     */
    VOICE_OPERATOR_ORG_ID: optionalNonEmpty().pipe(z.uuid().optional()),
    /**
     * DevResponse Voice's public origin, written exactly (`https://voice.example.com`,
     * no trailing slash). The token endpoint mints a Voice token for the
     * resource `<VOICE_PUBLIC_ORIGIN>/v1` and nothing else; unset, that
     * resource is `invalid_target` like any unknown one. A setting, never
     * taken from a request.
     */
    VOICE_PUBLIC_ORIGIN: optionalNonEmpty(),
    /* ----------------------------------------------------------------- */
    /*  MCP agent gateway (design docs/design-mcp-agent-gateway.md)      */
    /* ----------------------------------------------------------------- */
    /**
     * Master switch for the `/api/mcp` Model Context Protocol endpoint.
     * DARK by default. The endpoint authenticates with the same bearer
     * credential the machine API accepts, so it is only usable where
     * API_KEYS_ENABLED / API_JWT_ENABLED are also on.
     */
    MCP_ENABLED: z
      .string()
      .optional()
      .transform((value) => value === "1" || value === "true"),
    /**
     * Rollout grace for RFC 8707 audience binding at `/api/mcp` (review
     * #50/#53). OFF (default): the gateway accepts only JWTs minted with
     * `resource=<origin>/api/mcp` (an MCP audience). ON (`1`/`true`): legacy
     * tokens carrying the plain v1 audience (`API_JWT_AUDIENCE`) are ALSO
     * accepted, so existing agents keep working while they migrate to
     * requesting the MCP resource. Unset it once every agent has moved.
     * API keys are not audience-bound and are unaffected either way.
     */
    MCP_AUDIENCE_GRACE: z
      .string()
      .optional()
      .transform((value) => value === "1" || value === "true"),
    /**
     * Origin the MCP gateway self-calls when a tool invokes `/api/v1`
     * (review #55). Unset (default) it is `BETTER_AUTH_URL` — i.e. the
     * public origin, which on a proxied deployment (Vercel's edge, an
     * ingress) re-enters through the proxy. Point this at an origin that
     * reaches the app DIRECTLY (e.g. `http://127.0.0.1:3000`) to keep the
     * hop internal; that is also what makes `MCP_FORWARD_CLIENT_IP`
     * meaningful, since an appending proxy overwrites the forwarded value.
     * An http(s) origin (F-22, `superRefine` below): the agent's bearer rides
     * on the hop, so production needs https unless the target is loopback,
     * which the same-host hop always can be. An empty value is unset.
     */
    MCP_DISPATCH_BASE_URL: optionalNonEmpty(),
    /**
     * Whether the gateway forwards the AGENT's resolved client IP to the v1
     * route on that self-call, as `x-forwarded-for` (review #55). ON by
     * default (today's behaviour): correct only where the self-fetch reaches
     * the app without an appending proxy — see `MCP_DISPATCH_BASE_URL`. Set
     * to `0`/`false` where it does traverse one, so v1 audits the gateway hop
     * honestly instead of a value the proxy silently discards.
     */
    MCP_FORWARD_CLIENT_IP: z
      .string()
      .optional()
      .transform((value) => value !== "0" && value !== "false"),
    /** Master switch for the `/api/mcp/register` self-registration endpoint (RFC 7591). DARK by default. */
    MCP_REGISTRATION_ENABLED: z
      .string()
      .optional()
      .transform((value) => value === "1" || value === "true"),
    /**
     * `approval` (default): a self-registered agent's service account is
     * `pending_approval` and cannot mint a token until an admin activates it.
     * `open`: the account is active immediately but the client still holds
     * ZERO scopes, so every tool 403s until an admin grants scopes.
     */
    MCP_REGISTRATION_MODE: z.enum(["approval", "open"]).default("approval"),
    /**
     * Target org slug/id used when a registration request omits
     * `organization`. Once set, a caller-supplied `organization` is REFUSED
     * unless it names this org or one in `MCP_REGISTRATION_ALLOWED_ORGS` —
     * a public caller must not be able to steer a registration into any
     * tenant the operator did not open (review #51).
     */
    MCP_REGISTRATION_DEFAULT_ORG: z.string().optional(),
    /**
     * Comma-separated org slugs/ids a registration request may name in
     * `organization` (review #51). Unset: only the default org (when one is
     * configured) is reachable; with neither set, any active org resolves —
     * the pre-#51 behaviour, kept for deployments that deliberately run an
     * open multi-tenant registration endpoint.
     */
    MCP_REGISTRATION_ALLOWED_ORGS: z.string().optional(),
    /**
     * Max SELF-REGISTERED active OAuth clients per org before registration
     * is refused (0 = unlimited). Admin-created clients never count toward
     * this quota (review #51), so junk self-registrations can never lock an
     * admin out of creating clients — and vice versa.
     */
    MCP_REGISTRATION_MAX_PER_ORG: z.coerce.number().int().nonnegative().default(50),
    /**
     * Age in days after which a still-`pending_approval` self-registration
     * is expired by the reaper (`GET /api/internal/mcp-registration-reap` /
     * `pnpm mcp:reap`), so junk registrations do not pile up in the Agents
     * console indefinitely (review #13, #51). 0 disables the sweep; a BLANK
     * value means "unset" (default 7) — `z.coerce` alone would turn
     * `MCP_REGISTRATION_PENDING_TTL_DAYS=` into 0 and silently disable it.
     */
    MCP_REGISTRATION_PENDING_TTL_DAYS: z.preprocess(
      (value) => (value === "" ? undefined : value),
      z.coerce.number().int().nonnegative().default(7),
    ),
    /* ----------------------------------------------------------------- */
    /*  OAuth provider: apps a person approves to act for them            */
    /* ----------------------------------------------------------------- */
    /**
     * Master switch for connecting outside apps (Claude, ChatGPT, …) with the
     * owner's approval (ADR-0004). DARK by default: off, the authorization
     * server's endpoints and metadata answer 404 and Account shows no
     * "Connected apps".
     */
    OAUTH_PROVIDER_ENABLED: z
      .string()
      .optional()
      .transform((value) => value === "1" || value === "true"),
    /**
     * The services an approved app may call, as a JSON array of
     * `{"resource", "name", "scopes"}` (`src/lib/oauth-provider/config.ts`).
     * Required while the provider is enabled.
     */
    OAUTH_PROVIDER_RESOURCES: optionalNonEmpty(),
    /**
     * Comma-separated hosts whose client metadata documents are accepted, i.e.
     * which apps may ask a person for approval. Unset: claude.ai, chatgpt.com.
     */
    OAUTH_PROVIDER_CLIENT_HOSTS: optionalNonEmpty(),
    SEED_ADMIN_EMAIL: z.string().email().optional(),
    SEED_ADMIN_PASSWORD: z.string().optional(),
    // F-40: SEED_DEFAULT_ORGANIZATION_SLUG is gone. Nothing ever read it, and
    // the default org is identified by `is_default`, not by a slug an env var
    // could name. A deployment that still sets it is unaffected (unknown keys
    // are ignored).
    /* ----------------------------------------------------------------- */
    /*  Documentation viewer (src/app/[locale]/(secure)/app/docs)        */
    /* ----------------------------------------------------------------- */
    /** Source backend for documents. Phase 1 supports `filesystem` only. */
    DOCS_SOURCE: z.enum(["filesystem"]).default("filesystem"),
    /**
     * Absolute or cwd-relative path to the document root. Defaults to the
     * repo's `docs/` folder. The safe-path resolver canonicalizes this and
     * confines every slug to stay inside it.
     */
    DOCS_ROOT: z.string().optional(),
    /**
     * Content root for the Help viewer (`/app/help`) — the docs viewer's
     * sibling space. Defaults to the repo's `help/` folder. Shares
     * `DOCS_SOURCE` / `DOCS_INTERNAL_VISIBLE` with the docs space.
     */
    HELP_ROOT: z.string().optional(),
    // I-06: DOCS_ALLOW_MDX_EXECUTION is gone. It was parsed here and read
    // nowhere, while the docs described it as the switch for executing author
    // MDX; nothing in the viewer can execute document code, whatever it held.
    // A deployment that still sets it is unaffected (unknown keys are ignored).
    /** When false, documents marked `visibility: internal` never render. */
    DOCS_INTERNAL_VISIBLE: z
      .string()
      .optional()
      .transform((value) => value === "1" || value === "true"),
  })
  .superRefine((env, ctx) => {
    // A configured provider without its credentials should fail at boot,
    // not at first send.
    if (env.EMAIL_PROVIDER === "resend" && !env.RESEND_API_KEY) {
      ctx.addIssue({ code: "custom", path: ["RESEND_API_KEY"], message: "required for resend" });
    }
    if (env.EMAIL_PROVIDER === "mailgun" && !env.MAILGUN_API_KEY) {
      ctx.addIssue({ code: "custom", path: ["MAILGUN_API_KEY"], message: "required for mailgun" });
    }
    if (env.EMAIL_PROVIDER === "mailgun" && !env.MAILGUN_DOMAIN) {
      ctx.addIssue({ code: "custom", path: ["MAILGUN_DOMAIN"], message: "required for mailgun" });
    }
    // JWT access tokens require a signing key (and issuer) to be present
    // at boot rather than failing on the first token mint.
    if (env.API_JWT_ENABLED && !env.API_JWT_PRIVATE_KEY) {
      ctx.addIssue({
        code: "custom",
        path: ["API_JWT_PRIVATE_KEY"],
        message: "required when API_JWT_ENABLED",
      });
    }
    // MCP discovery consistency (review #57). `/.well-known/oauth-
    // authorization-server` is served from BETTER_AUTH_URL and names the token
    // + JWKS endpoints under that same origin, but advertises `issuer` =
    // API_JWT_ISSUER (the value tokens actually carry as `iss`). RFC 8414 §3.3
    // requires the issuer to be the URL the metadata was retrieved from, so a
    // divergent API_JWT_ISSUER produces a document a compliant MCP client MUST
    // reject — and it cannot be fixed by pointing the client elsewhere,
    // because no metadata is served at the issuer's origin. Fail at boot with
    // the gateway on, rather than shipping undiscoverable metadata.
    if (
      env.MCP_ENABLED &&
      env.API_JWT_ISSUER &&
      !isSameIdentifier(env.API_JWT_ISSUER, env.BETTER_AUTH_URL)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["API_JWT_ISSUER"],
        message:
          "must be unset or identical to BETTER_AUTH_URL when MCP_ENABLED — the OAuth discovery " +
          "documents are served from BETTER_AUTH_URL and RFC 8414 requires the advertised issuer " +
          "to match that location",
      });
    }
    // Production hardening (AUTH-5): the rate-limit kill switch disables
    // Better Auth's sign-in brute-force protection. It exists only for
    // test/CI suites that sign in faster than the per-IP limiter allows.
    // Refuse it in a real production deployment so it can never silently
    // weaken auth. CI is still permitted: the browser job runs `next start`
    // (NODE_ENV=production) and sets CI=true, which is the legitimate case.
    if (env.AUTH_RATE_LIMIT_DISABLED && env.NODE_ENV === "production" && !process.env.CI) {
      ctx.addIssue({
        code: "custom",
        path: ["AUTH_RATE_LIMIT_DISABLED"],
        message:
          "must not be enabled in a production deployment (it disables sign-in rate limiting); permitted only outside production or in CI",
      });
    }
    // Signing-key hygiene (audit #12/#22, review #5). BETTER_AUTH_SECRET signs
    // sessions; the SSO handoff is signed by an independent asymmetric key
    // (SSO_HANDOFF_PRIVATE_KEY, validated as an Ed25519 JWK above) and the
    // machine API by another (API_JWT_PRIVATE_KEY) — three distinct trust
    // domains. Refuse one keypair doing double duty.
    if (env.SSO_HANDOFF_PRIVATE_KEY && env.SSO_HANDOFF_PRIVATE_KEY === env.API_JWT_PRIVATE_KEY) {
      ctx.addIssue({
        code: "custom",
        path: ["SSO_HANDOFF_PRIVATE_KEY"],
        message: "must differ from API_JWT_PRIVATE_KEY (they sign distinct trust domains)",
      });
    }
    // Origin-valued variables (F-22). Each must be an http(s) origin, and https
    // in production unless the host is loopback (`next build`'s placeholders
    // and CI's `next start` run under NODE_ENV=production on
    // http://localhost:3000). The two issuers are EXACT: they are stamped into
    // tokens as `iss` and compared character for character by the verifier,
    // so a trailing slash is refused rather than normalised — the peer holds
    // its own copy and would not normalise it. The prod incident this closes:
    // SSO_HANDOFF_ISSUER=httsp://… booted, signed, and broke every satellite.
    const production = env.NODE_ENV === "production";
    const origins: ReadonlyArray<readonly [string, string | undefined, boolean]> = [
      ["BETTER_AUTH_URL", env.BETTER_AUTH_URL, false],
      ["SSO_HANDOFF_ISSUER", env.SSO_HANDOFF_ISSUER, true],
      ["API_JWT_ISSUER", env.API_JWT_ISSUER, true],
      ["MCP_DISPATCH_BASE_URL", env.MCP_DISPATCH_BASE_URL, false],
      ["MAILGUN_BASE_URL", env.MAILGUN_BASE_URL, false],
      ["VOICE_PUBLIC_ORIGIN", env.VOICE_PUBLIC_ORIGIN, true],
    ];
    for (const [key, value, exact] of origins) {
      if (typeof value !== "string") continue;
      const problem = httpOriginProblem(value, { production, exact });
      if (problem) ctx.addIssue({ code: "custom", path: [key], message: problem });
    }
    // Each bad entry is named by its position, never echoed: an entry can
    // carry credentials (`https://user:pass@host`), and the problem sentence
    // already shows the canonical origin wherever the entry parses.
    const badTrustedOrigins = splitEnvList(env.ADMIN_TRUSTED_ORIGINS).flatMap((entry, index) => {
      const problem = httpOriginProblem(entry, { production });
      return problem ? [`entry ${index + 1} ${problem}`] : [];
    });
    if (badTrustedOrigins.length > 0) {
      ctx.addIssue({
        code: "custom",
        path: ["ADMIN_TRUSTED_ORIGINS"],
        message: `every entry must be an http(s) origin; ${badTrustedOrigins.join("; ")}`,
      });
    }
    // OAuth provider (ADR-0004): a bad list would otherwise surface as a refused
    // approval, or as a scope with no text on the approval page.
    const resources = parseOAuthProviderResources(env.OAUTH_PROVIDER_RESOURCES, { production });
    if (!resources.ok) {
      ctx.addIssue({
        code: "custom",
        path: ["OAUTH_PROVIDER_RESOURCES"],
        message: resources.problems.join("; "),
      });
    } else if (env.OAUTH_PROVIDER_ENABLED && resources.value.length === 0) {
      ctx.addIssue({
        code: "custom",
        path: ["OAUTH_PROVIDER_RESOURCES"],
        message: "required when OAUTH_PROVIDER_ENABLED",
      });
    }
    const clientHosts = parseOAuthProviderClientHosts(env.OAUTH_PROVIDER_CLIENT_HOSTS);
    if (!clientHosts.ok) {
      ctx.addIssue({
        code: "custom",
        path: ["OAUTH_PROVIDER_CLIENT_HOSTS"],
        message: clientHosts.problems.join("; "),
      });
    }
    // The sender, when this deployment really sends mail (F-27). A From the
    // provider refuses fails every reset, verification and invitation email
    // on attempt 1 while sign-up still says "check your inbox", and the
    // default is exactly such a From. Production only, and only with a
    // provider: the outbox-only mode never hands the From to anyone, and
    // neither do `next build`'s placeholders or CI's `next start`, which set
    // no provider.
    if (production && env.EMAIL_PROVIDER) {
      const problem =
        env.EMAIL_FROM === DEFAULT_EMAIL_FROM
          ? `must be set when EMAIL_PROVIDER is set in production: unset, it defaults to ${DEFAULT_EMAIL_FROM}, which no provider sends from, so every password-reset, verification and invitation email would fail`
          : (emailFromProblem(env.EMAIL_FROM) ??
            (env.EMAIL_PROVIDER === "mailgun" && env.MAILGUN_DOMAIN
              ? mailgunFromAlignmentProblem(env.EMAIL_FROM, env.MAILGUN_DOMAIN)
              : null));
      if (problem) ctx.addIssue({ code: "custom", path: ["EMAIL_FROM"], message: problem });
    }
    // COOKIE_DOMAIN must cover the deployment's own host, must not be a public
    // suffix, and must be spelt the way a browser reads it (F-22) — otherwise
    // the browser drops the session cookie and every sign-in "succeeds"
    // without signing anyone in. Empty means unset, exactly as
    // `src/lib/auth.ts` reads it.
    if (env.COOKIE_DOMAIN) {
      const problem = cookieDomainProblem(env.COOKIE_DOMAIN, env.BETTER_AUTH_URL, { production });
      if (problem) ctx.addIssue({ code: "custom", path: ["COOKIE_DOMAIN"], message: problem });
    }
    // Client-IP source (F-17): a typo must fail at boot, not silently put every
    // request in one shared limiter bucket (the runtime read fails closed).
    const ipSource = parseClientIpSource(env.CLIENT_IP_SOURCE);
    if (!ipSource.ok) {
      ctx.addIssue({ code: "custom", path: ["CLIENT_IP_SOURCE"], message: ipSource.reason });
    }
    // Origin allow-list hygiene (review #14): every configured suffix must be
    // a registrable domain. `localhost` is tolerated outside production for
    // the local satellite rig. Unset is NOT an error (SSO may be unused) —
    // production then fails closed on registration, see getServerEnv().
    const badSuffixes = invalidOriginSuffixes(env.SSO_ALLOWED_ORIGIN_SUFFIXES, {
      allowLocalhost: env.NODE_ENV !== "production",
    });
    if (badSuffixes.length > 0) {
      ctx.addIssue({
        code: "custom",
        path: ["SSO_ALLOWED_ORIGIN_SUFFIXES"],
        message: `every entry must be a registrable domain (at least one label beyond the public suffix — never a bare TLD such as "com" or a public suffix such as "co.uk" / "github.io"); rejected: ${badSuffixes.join(", ")}`,
      });
    }
    // And a production deployment must never boot on a publicly-known
    // .env.example placeholder — an env copied but not edited fails closed.
    if (env.NODE_ENV === "production") {
      for (const key of ["BETTER_AUTH_SECRET"] as const) {
        if (EXAMPLE_SECRET_PLACEHOLDERS.has(env[key])) {
          ctx.addIssue({
            code: "custom",
            path: [key],
            message:
              "must not use the .env.example placeholder in production — generate a real random secret (openssl rand -base64 32)",
          });
        }
      }
    }
  });

export type ServerEnv = z.infer<typeof serverEnvSchema>;

/**
 * NaN-safe integer read straight from `process.env`, for modules that must not
 * trigger full-schema validation — notably `src/db/database.ts`, which is
 * imported by env-poor cron scripts (`outbox:drain`, `db:prune`) that should
 * not require every app secret to be present just to open a pool.
 *
 * Returns `fallback` when the value is absent, non-numeric, non-integer, or
 * below `min` (default 1) — so `PGPOOL_MAX=abc` yields the default, never the
 * `NaN` that `Number(x ?? N)` silently produced (P2-12). The same vars are also
 * declared in {@link serverEnvSchema}, so a running server still fails fast on a
 * bad value via {@link getServerEnv}; this is the defensive read for the early /
 * script path. Keep the defaults here in sync with the schema.
 */
export function intFromEnv(name: string, fallback: number, min = 1): number {
  const n = Number(process.env[name]);
  return Number.isInteger(n) && n >= min ? n : fallback;
}

let cached: ServerEnv | null = null;

/**
 * `next build` evaluates server modules while collecting page data, and
 * CI/preview builders (e.g. Vercel) typically have no runtime secrets
 * configured. In that phase we substitute placeholders instead of
 * failing the build — the instances constructed with them are discarded
 * after collection, and the strict parse re-runs at real server boot.
 * `SKIP_ENV_VALIDATION` covers non-Next build harnesses (Docker, CI).
 */
function isBuildPhase(): boolean {
  // The genuine Next.js production *build* always sets this — and never the
  // running server (which is `phase-production-server`). Always safe to honor.
  if (process.env.NEXT_PHASE === "phase-production-build") return true;
  // SKIP_ENV_VALIDATION is an escape hatch for non-Next build harnesses
  // (Docker layers, codegen scripts). It must NEVER mask missing/invalid
  // secrets in a real production *runtime*, or the server would silently boot
  // on placeholder auth secrets. Honor it only outside production (OPS-6).
  if (process.env.SKIP_ENV_VALIDATION && process.env.NODE_ENV !== "production") return true;
  return false;
}

function buildPhasePlaceholders(): ServerEnv {
  return serverEnvSchema.parse({
    NODE_ENV: "production",
    // ≥32 chars so it satisfies the tightened min-length rule; discarded after
    // build-time page-data collection (never a running-server secret). No SSO
    // signing key: it is optional, and the build never signs.
    BETTER_AUTH_SECRET: "build-phase-placeholder-better-auth-secret",
    BETTER_AUTH_URL: "http://localhost:3000",
    DATABASE_URL: "postgresql://build:build@localhost:5432/build",
    SSO_HANDOFF_ISSUER: "http://localhost:3000",
    SSO_HANDOFF_AUDIENCE_PREFIX: "build-placeholder",
    SSO_HANDOFF_APPLICATION_ID: "build-placeholder",
  });
}

/**
 * Returns the parsed and validated server environment.
 *
 * Throws on first access if any required variable is missing or invalid.
 * Cached after the first successful parse.
 */
export function getServerEnv(): ServerEnv {
  if (cached) return cached;
  const parsed = serverEnvSchema.safeParse(process.env);
  if (!parsed.success) {
    if (isBuildPhase()) {
      // Intentionally NOT cached: only the build worker should ever see
      // placeholder values.
      return buildPhasePlaceholders();
    }
    // Name each invalid key with its rule, never its value: no message in the
    // schema quotes a secret (zod's own messages name the expected type, not
    // the input), while the rule is what an operator needs when the value
    // itself sits in write-only storage — the week-long `httsp://` issuer was
    // a Vercel "sensitive" variable nobody could read back (F-22).
    const invalid = parsed.error.issues
      .map((issue) => `${issue.path.join(".")} (${issue.message})`)
      .join("; ");
    throw new Error(`Invalid server environment variables: ${invalid}`);
  }
  cached = parsed.data;
  warnIfOriginAllowListUnset(cached);
  return cached;
}

/**
 * The names of the server variables that fail {@link serverEnvSchema}, sorted
 * and without duplicates; empty when the environment is valid. For the
 * readiness probe's log line (F-26), which must name what to fix without
 * repeating a value: the rule messages {@link getServerEnv} throws may quote a
 * non-secret value back (an origin's canonical form), so only the key names
 * leave this function. A cross-field issue that names no key is reported as
 * `(schema)`.
 */
export function invalidServerEnvKeys(source: NodeJS.ProcessEnv = process.env): string[] {
  const parsed = serverEnvSchema.safeParse(source);
  if (parsed.success) return [];
  const keys = parsed.error.issues.map((issue) =>
    issue.path.length > 0 ? String(issue.path[0]) : "(schema)",
  );
  return [...new Set(keys)].sort();
}

/**
 * Boot-time warning (review #14): a production deployment with no
 * `SSO_ALLOWED_ORIGIN_SUFFIXES` can register NO enterprise-app origin
 * (`allowedOriginSuffixes()` fails closed rather than deriving a possibly
 * bare public suffix from the host). Not a boot failure — SSO may be unused —
 * but loud, so the operator sees it before the first `origin_not_allowed`.
 * `console.warn` on purpose: this module must stay importable from `tsx`
 * scripts, where the `server-only` pino logger cannot resolve. Skipped during
 * `next build` (no running server; the strict parse re-runs at real boot).
 */
function warnIfOriginAllowListUnset(env: ServerEnv): void {
  if (env.NODE_ENV !== "production") return;
  if (process.env.NEXT_PHASE === "phase-production-build") return;
  if (splitOriginSuffixList(env.SSO_ALLOWED_ORIGIN_SUFFIXES).length > 0) return;
  console.warn(
    "[env] SSO_ALLOWED_ORIGIN_SUFFIXES is unset: in production the enterprise-app origin allow-list is EMPTY (no origin can be registered for SSO handoff). Set it to the registrable domain(s) your satellites live under, e.g. devresponse.com — see docs/configuration.md#single-sign-on-handoff",
  );
}
