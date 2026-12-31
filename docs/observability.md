---
title: Observability
description: What signals the app emits, how to correlate them in an incident, and what's on the roadmap.
group: General
order: 100
---

# Observability

_Audience: operators and on-call engineers. What signals the app emits today, how to
correlate them during an incident, and what is deliberately still on the roadmap._

---

## 1. What ships today

| Signal | Source | Notes |
| --- | --- | --- |
| **Structured logs** | `src/lib/observability/logger.server.ts` | Pino, JSON to stdout. Ships regardless of whether Sentry is configured — your platform's log drain is the primary sink. |
| **Server-error logging** | `logServerError(...)`, reached through the error helpers and `withAdminRoute` / `withV1Route` (`src/lib/http/route-handler.server.ts`), + `onRequestError` (`src/instrumentation.ts`) | Every 5xx built with `adminErrorResponse` / `problemResponse` is logged with its `x-request-id`. On the wrapped routes (see the next row) a handler that throws becomes such a response: `500 internal_error`, logged as `admin.internal_error` / `v1.internal_error` under the id the response carries (F-29). The MCP transport and registration log theirs as `mcp.internal_error` / `mcp.register.internal_error` and answer in their protocol's error shape (A-12). A fault outside them (a page or server-component render, a server action, an exempt route) reaches `onRequestError`, which can tag it only with an inbound id it honoured, since nothing minted one for it. Its `route.unhandled_error` line carries Next's digest as `err.digest` (the value a page error boundary shows as the Support ID when the browser SDK is off, and the root boundary as its Reference) and the route's file pattern and type as `routePath` / `routeType`, never the concrete path (F-110). Both paths forward to Sentry when enabled. |
| **Request-id correlation** | `src/lib/request-id.ts` (`normalizeInboundRequestId`) + `src/lib/http/request-id.server.ts` (`getOrCreateRequestId`) + `src/lib/http/route-handler.server.ts` | Accepts an inbound `x-request-id` only as a UUID and only with a forwarded chain present (a weak bar — see [§4](#4-correlating-an-incident)); otherwise mints one. Stamped on **every** response of the wrapped routes, successes and uncaught 500s alike: the administrator console, `/api/v1`, the first-party `/api/account`, `/api/preferences`, `/api/invitations`, `/api/navigation` and SSO launch/consume routes, and the MCP transport and registration (A-12). The same id is on every audit row the route writes itself. A row written by one of Better Auth's own database hooks is not tied to a response: the catch-all that runs most of them is exempt, and when a wrapped route calls `auth.api.*` Better Auth hands the hook a copy of the headers and no request, so the `auth.session.created` login row behind an SSO consume has no request id. Exempt, each for a stated reason in `tests/unit/route-request-id-invariant.test.ts`: the Better Auth catch-all, the health probes, `/api/metrics`, the cron and CSP-report sinks, the docs/help image streams, and the public cacheable documents (`/api/v1/jwks.json`, `/api/v1/openapi.json`, `/api/sso/jwks.json`, which a shared cache would serve to other callers along with one request's id). |
| **Audit events** | `src/lib/audit.server.ts` → `app_audit_events` | Durable record of security-relevant actions (auth, admin mutations, SSO, token mint/revoke, exports), each stamped with the request id when it has one (see the row above). Append-only; retention is an ops concern — see the note below. Written only for a caller something has verified (session, credential, signed SSO token); `user_agent` is capped at 512 characters. |
| **Pre-auth refusals** | `logPreAuthRefusal` (`src/lib/observability/pre-auth-refusal.server.ts`) | A request refused **before** its caller is authenticated — the CSRF origin guard on every cookie surface, an SSO consume without a verifiable token, a signed-out SSO launch, a failed email/password sign-in (F-55, with a keyed `emailHash` in place of the address) — writes **no audit row** (an anonymous loop must not grow the append-only table, F-15). It logs one `kind: "pre_auth_refusal"` line (event type, reason, request id, capped `User-Agent`, method, path — no client IP, which the log stream never carries; `warn` for `denied`, `error` for `failure`) and increments `devresponsekit_pre_auth_refusals_total` ([§5](#5-metrics)). The full list is in [admin-manager.md §12](./admin-manager.md#12-audit-model). |
| **CSP violation sink** | `POST /api/security/csp-report` | The enforcing CSP (`src/proxy.ts`) reports blocks here; rate-limited + aggregated per directive. |
| **Email delivery** | `recordOutboxDelivery` (`src/lib/email/delivery-telemetry.server.ts`) | Every delivery outcome written to an `app_outbox` row, by the inline attempt (which the administrator test send also uses) and by the drain worker, increments `devresponsekit_outbox_delivery_total` ([§5](#5-metrics)) in the process that wrote the row. The inline attempt and the `/api/internal/outbox-drain` cron route run in the server, so their outcomes reach `/api/metrics`. A `pnpm outbox:drain` run is its own short-lived process, so its outcomes do not: they show only in its log lines, its summary line and the rows themselves (see §5). A failure also logs one `kind: "email_delivery"` line: `error` for a terminal one (`failed`, `expired`), `warn` for a transient one the worker will retry (F-27). A `superseded` row, an invitation email the drain dropped because its invitation was revoked, resent, accepted or deleted since it was queued (F-100), is counted but not logged: it was withdrawn, not lost. An invitation email that carries no accept link at all (a template edited to drop `{{acceptUrl}}`) is a logged `failed` instead. The line carries the outcome, a `reason` (`provider_rejected`, `attempts_exhausted`, `token_expired`, `invitation_link_missing`, `transient`), the outbox id, template, provider, attempt count, the provider's HTTP status (`providerStatus`), the error class and a system error code. It never carries the recipient, subject, body, template variables or the provider's response text; the row's sanitized `error` column holds that text, found by `outboxId`. The inline send's retries (F-99) report once, with their attempt count. When the row cannot be updated after a delivered send, `email delivered but its outbox row was not updated` is logged at `error` with the outbox id (F-101): the row stays `pending`, and the drain re-attempts it under the same idempotency key once its lease runs out. After a failed send the line is `email not delivered and its outbox row was not updated`, with the same outcome for the row. Either way the send returns the provider's answer instead of throwing. |
| **Metrics (opt-in)** | `GET /api/metrics`, `src/lib/observability/metrics.server.ts` | Prometheus text exposition: Node process defaults (heap, RSS, event-loop lag and utilization, GC, CPU) + the `…_rate_limit_denials_total{scope}`, `…_pre_auth_refusals_total{event_type}` and `…_outbox_delivery_total{outcome,template}` business counters. Token-guarded (`METRICS_TOKEN`), **fails closed**. First increment — see [§5 Metrics](#5-metrics). |
| **Error monitoring (opt-in)** | `src/sentry.{server,edge}.config.ts`, `src/instrumentation-client.ts` (browser init), `src/lib/observability/sentry-shared.ts` | Sentry engages only when `NEXT_PUBLIC_SENTRY_DSN` is set. Errors, spans, breadcrumbs and Session Replay are all scrubbed (cookies, query strings, emails, tokens, secret-like values) before they leave the process — see [§3](#3-redaction--scrubbing-policy). |
| **Liveness / readiness / startup** | `GET /api/health`, `GET /api/health/ready`, `GET /api/health/started` | Unauthenticated, `no-store`. `/started` answers as `/ready` until that passes once in the process, then `200` without the database: for a host with a single check that it keeps asking, such as Railway, where `/ready` would take every copy out over one database fault. `/ready` returns `200` when the environment passes its schema, the database is reachable, the ledger holds every core migration the build needs **and** Better Auth's own schema check finds every table and column it writes (F-26); `503` with `reason: config_invalid`, `database_unreachable` or `schema_behind` otherwise (invalid variable names, missing ids and missing Better Auth tables go to the log under `kind: "config-invalid"`, `"schema-behind"` and `"auth-schema-behind"`, never the body). The email provider is deliberately not probed: a provider outage or a rejected sender would take every instance out of rotation, and sign-in with it, over mail the outbox retries anyway; the sender's shape is checked at boot and each delivery's outcome is in the email delivery signal above (F-27). Wire both to your orchestrator probes (see [deployment.md §4](./deployment.md#4-deploy--post-deploy-verification) and [docker.md §7](./docker.md)). |
| **Process-fault handlers** | `src/lib/process-errors.server.ts` | `unhandledRejection` / `uncaughtException` are logged + captured to Sentry (not swallowed) so a fault that escaped every request boundary is visible in the log stream. They do **not** exit — Next 16 treats both as non-fatal — unless `PROCESS_FATAL_ON_UNCAUGHT=1` opts uncaught exceptions into `exit(1)` (review #23; see [configuration.md](./configuration.md)). |

> **Retention is an ops concern.** `app_audit_events` and `app_outbox` grow
> without bound unless the retention prune runs. It applies the configured
> windows (`AUDIT_RETENTION_DAYS`, default 365; `OUTBOX_RETENTION_DAYS`,
> default 90) and prunes expired token revocations and long-expired SSO
> handoff nonces. On Vercel the daily `/api/internal/outbox-drain` cron runs
> it after each drain and logs a `kind: "retention"` line with the counts
> (F-96). Elsewhere, schedule
> **`pnpm db:prune`** (`scripts/prune-retention.ts`) or call that route. See
> [Deployment](./deployment.md#4-deploy--post-deploy-verification).

## 2. Configuration

All observability is **opt-in and env-driven**; a default build emits structured logs and
nothing else. The full Sentry variable set lives in the Observability section of
[configuration.md](./configuration.md). The essentials:

- `NEXT_PUBLIC_SENTRY_DSN` — **presence enables** client + server monitoring and the
  build-time plugin. The client half needs it at **build** time; for the Docker image
  that means a `--build-arg` ([docker.md §2](./docker.md#browser-side-sentry-values-are-build-arguments)).
- `SENTRY_DSN` — server DSN (defaults to the public DSN).
- `SENTRY_ORG` / `SENTRY_PROJECT` / `SENTRY_AUTH_TOKEN` — **build/CI only**, for source-map
  upload. Never expose `SENTRY_AUTH_TOKEN` to the client.

## 3. Redaction & scrubbing policy

Two layers, both fail-safe (redact-by-default):

- **Logs** — the Pino logger redacts any `password`, `token`, `secret`, `authorization`, or
  `cookie` field (and their nested `*.` variants) to `[redacted]` before serialization —
  covering session tokens, API-key secrets, and the Better Auth secret. Never log a
  plaintext credential; the audit log records **metadata only**.
- **Sentry** — `sentry-shared.ts` strips cookies, query strings, URL fragments, request
  bodies, the `referer` header and the proxy's `x-drk-request-target` (which carries the
  page's query for the sign-in `returnTo`, F-70), emails, bearer/API tokens, and
  secret-like values from
  **every channel an event leaves by**:
  - **error events** (`beforeSend`): the request, user, message, exception values,
    breadcrumbs, the transaction name, and every context value whose key ends in `path` or
    `url`. The last one matters because the `onRequestError` hook records the raw request
    path, query included, as `contexts.nextjs.request_path` (F-23);
  - sampled **spans** (`beforeSendSpan`), the root span of each request included: every
    attribute (`url.full`, `url.query`, `url.fragment`, the `http.request.header.*` arrays,
    the request body, the client address, the `user.*` attributes the SDK copies from the
    scope, `sentry.segment.name`, …) and every span name. Sentry 11 **streams** spans and
    sends no transaction events, so this one hook is the only way a span leaves; it has no
    `beforeSendTransaction`. The SDK silently skips a `beforeSendSpan` that does not match
    its trace lifecycle, so all three configs pin `traceLifecycle: "stream"`. The pin also
    overrides `SENTRY_TRACE_LIFECYCLE`, on purpose: the server and edge SDKs read that
    variable when the option is unset, and `static` there would turn every span into a
    transaction event that no hook scrubs. `tests/unit/sentry-config.test.ts` (which runs
    the server and edge configs through their real SDKs with the variable set) and
    `tests/unit/sentry-browser-spans.test.ts` prove the real SDK calls the hook. If the hook
    ever throws, Sentry 11 would send the span unmodified, so the scrubber fails closed
    instead: the span loses its attributes and its name (R11);
  - the **trace header** of every envelope, errors' included, and the `baggage` header the
    SDK adds to outgoing requests: both carry the trace's dynamic sampling context, whose
    `transaction` is the root span's name, and none of the hooks above sees them. The
    `ScrubDynamicSamplingContext` integration in all three configs scrubs that name as the
    SDK builds the context (R11);
  - **breadcrumbs** (`beforeBreadcrumb`), as they are recorded. The URL loses its query,
    and the `url.query` / `url.fragment` keys are dropped: the SDK's outgoing-request
    breadcrumbs on the server copied the fragment verbatim whatever the policy said until
    Sentry 11.25, which applies `urlQueryParams` to fragments too;
  - **Session Replay** (browser only, F-23), which none of the hooks above reach. The
    `replay_event` (`urls`, `request.url`, the `Referer` header) goes through an event
    processor. The SDK's own recording frames (navigation, request and asset spans; click
    and hydration-error breadcrumbs) go through `beforeAddRecordingEvent`. rrweb's DOM
    events (the page URL each snapshot starts with, each element's `href` / `src` /
    `action`, and any other attribute value holding a token or an email) go through an
    rrweb plugin. Text and typed inputs stay masked, media stays blocked, and hidden inputs
    are masked as well. The plugin is installed through a private SDK field. If an SDK
    upgrade removes that field, the app leaves Session Replay out instead of recording
    unscrubbed. If an upgrade keeps the field but stops using it,
    `tests/unit/sentry-replay.test.ts` fails, because it runs the real SDK and rrweb.

  The **client IP** is treated as user info and never sent: the IP-bearing proxy headers
  (`x-forwarded-for`, `x-real-ip`, the app-derived `x-drk-client-ip` that Better Auth's
  limiter keys on — review #35 — `cf-connecting-ip`, `true-client-ip`,
  `x-vercel-forwarded-for`, `forwarded`, `via`, …) are denied at write time and dropped by
  the hooks, as are the `client.address` / `network.peer.address` / `user.ip_address` span
  attributes (and the older `http.client_ip` spelling). The deny list is a set of names plus any
  header whose name contains `forwarded`, `-ip`, `remote-`, `via` or `-user`. On the server
  and edge runtimes it also holds the header `CLIENT_IP_SOURCE` names, read at startup,
  because that header can match none of those rules (Azure Front Door's `x-azure-clientip`
  has no `-ip`). The browser never sees it: the edge adds it on the way in.

  **One-time tokens in a URL are never sent.** Every URL- or path-valued field on the
  channels above loses its query string and fragment. The only secret the app carries as a
  **path segment**, Better Auth's `/reset-password/<token>`, is redacted by that route. It
  is matched by route, not by shape: every other route parameter is a record id, a locale,
  an org slug, an export name, a docs path or a provider id. Two tests fail when a new
  parameterised route appears, even one that reuses a parameter name such as `[id]`: the
  Better Auth endpoint classification, which lists each route path, and the `src/app` scan
  in `tests/unit/sentry-server-scrub.test.ts`, which lists each dynamic directory by its
  path.

  The SDK is also told not to _record_ cookies, query parameters, bodies, or user info in the first
  place (`dataCollection` in all three `Sentry.init` calls — this **replaces** the old
  `sendDefaultPii: false` bridge, which Sentry 11 removed, so every deny list it used to
  apply is spelled out explicitly); the hooks are the backstop (review #22). Because
  `dataCollection` builds on the SDK's own **permissive** defaults, the categories that
  default to _on_ are closed by name too — GraphQL documents/variables, database query
  values (`databaseQueryData`, which the bridge mapped to `false`), queue task arguments
  (`queues`, new in Sentry 11), MCP tool and prompt content (`mcp`, new by Sentry 11.25)
  and stack-frame local variables. They are inert until the
  matching integration is enabled; spelling them out is what keeps enabling one from
  silently opening a channel. `tests/unit/sentry-scrub.test.ts` asserts the policy **as
  the SDK resolves it**, exactly, so an upstream rename, a new category or a default flip
  fails the build instead of leaking.
- **Email outbox** — `src/lib/email/outbox-secrets.ts` redacts one-time links (the
  `/reset-password/<token>` path segment and every `token=` query value → `[redacted]`) from
  the `app_outbox` columns the administrator API can read (`subject`, `body_html`,
  `body_text`, `variables`) **at insert time**. The unredacted message exists only in memory
  for the inline delivery and, for retries, in the DB-only `delivery_payload` column, which
  the drain worker nulls once a row is terminal (`sent` / `failed`) and which no admin route
  selects (review #21).

When adding a field that could carry user data or a secret, extend the redaction list in the
same change.

## 4. Correlating an incident

`x-request-id` is the join key across every surface:

1. The client (or your edge/CDN) receives `x-request-id` on the response: on a
   success, on an error envelope (admin `{ error, message, requestId }` or RFC 7807
   `problem+json`, which also carry it as `requestId`), and on a `500 internal_error`
   from a handler that threw. Every admin, `/api/v1` and first-party API route stamps it
   (the exemptions are listed in [§1](#1-what-ships-today)). A page render has no such
   header; its error boundary shows a Support ID, which is the Sentry event id when
   the browser SDK is enabled (`NEXT_PUBLIC_SENTRY_DSN` set; otherwise Next's error
   digest, even with a server-only DSN), not a request id.
2. Grep the **log stream** for that id to find the structured server log + stack. A
   thrown handler logs `admin.internal_error` / `v1.internal_error` with the cause. For
   a page error, grep for the digest instead: the `route.unhandled_error` line carries it
   as `err.digest`, with the failing route as `routePath` / `routeType` (F-110). A Support
   ID that is a Sentry event id is looked up in Sentry.
3. Query **`app_audit_events`** by the same id to see the actor, tenant, and outcome of the
   action that triggered it. A request refused before authentication (a CSRF origin
   refusal, an unverifiable SSO token, a signed-out launch) has **no** row by design — its
   `pre_auth_refusal` log line from step 2 is the whole record.
4. If Sentry is enabled, the event carries the id as a tag for a fourth view with breadcrumbs.

An inbound `x-request-id` is preserved end-to-end when it is a UUID and the request
carries a forwarded chain (`TRUSTED_PROXY_COUNT` entries in `X-Forwarded-For`);
otherwise the server mints its own (`src/lib/request-id.ts`, review #99/#224). So an
edge/CDN trace id flows straight into server logs and audit rows.

**Do not read that as a trust boundary.** The UUID check is the load-bearing half:
it is what keeps control characters, markup and oversized junk out of the log line
and the Sentry tag (`instrumentation.ts` previously applied no validation at all).
The forwarded-chain half is client-supplied — any caller passes it by sending one
extra header, and behind a real edge it is true for every request. It does not even
stop a direct request: when a request arrives without `X-Forwarded-For`, Next.js fills
the header from the socket address before any handler or `onRequestError` reads it
(`??=`, see [Choosing the client-IP source](./configuration.md#choosing-the-client-ip-source)).
At the default `TRUSTED_PROXY_COUNT=1` it therefore rejects nothing, local development
included; at a higher count it rejects only a chain shorter than the count, such as a
request that went around one of the proxies. It does nothing against a deliberate forger
(F-17). A client can still pin
one id across many requests or reuse someone else's, and `app_audit_events.request_id`
is not unique. **Treat a request id as a correlation aid, never as proof that two
records belong to one request**, and never authorize or de-duplicate on it.

## 5. Metrics

A Prometheus scrape endpoint ships at **`GET /api/metrics`** (`src/lib/observability/metrics.server.ts`),
built on `@prometheus-io/client`, the Prometheus project's successor to the deprecated `prom-client`
(F-113; same API, metric names and exposition).
This is the **first increment** of the metrics roadmap (§6) — process health plus the first
business counter — not the full target set.

**What it exposes (Prometheus text exposition format, `Content-Type: text/plain; version=0.0.4; charset=utf-8`):**

- **Node/process defaults** (prefix `devresponsekit_`): heap, RSS, event-loop lag, GC, CPU,
  active handles — the highest signal-per-effort view for catching leaks and saturation, with
  zero application instrumentation. Since F-113 they include event-loop utilization
  (`devresponsekit_nodejs_eventloop_utilization_histogram` and `…_summary`), sampled by an
  unref'd 100 ms timer that starts with the defaults on the first scrape.
- **`devresponsekit_rate_limit_denials_total{scope}`** — a counter incremented on **every**
  rate-limit denial (HTTP 429), labelled by limiter scope. Unlike the sampled denial *audit*
  (which is flood-gated), this counts all denials, so a spike is the canonical abuse signal.
  Every 429 an API route answers is built on `recordRateLimitDenial`: the admin and
  first-party envelope, `/api/v1` (its mutation limiter, the token endpoint and the
  self-service key routes), the MCP transport and MCP registration. Before F-130 the v1
  mutation limiter, the key routes and registration answered uncounted, so a flood of them
  left this flat. The per-account sign-in budget counts under `auth.signin.email` (F-55);
  Better Auth's own per-IP limiter on the auth catch-all is not counted, and neither is the
  CSP sink's throttle, which answers 204, not 429.
- **`devresponsekit_rate_limit_shared_fallbacks_total{scope}`** — incremented each time the
  Postgres-backed pre-auth limiter (review #98) could not reach `app_rate_limits` and fell back
  to the in-process bucket for one cool-down. Non-zero means the deployment-wide floors are
  per-instance right now: the database is unhealthy or migration `0006` is not applied; the
  paired `warn` log line (`shared rate-limit backend unavailable`) carries the error. On a
  serverless deployment a zero here covers only the instance the scrape reached, so the log line
  is the signal to alert on (see the topology note below).
- **`devresponsekit_pre_auth_refusals_total{event_type}`** — incremented for every request
  refused before its caller is authenticated (F-15): `administrator.access.denied`,
  `api.access.denied`, `account.access.denied` and `invitation.access.denied` for the CSRF
  origin guard, `sso.consume.failure` for a consume without a verifiable token, an oversize
  confirm body (`413`, F-78) or a cross-site confirm, `sso.launch.failure` for a signed-out
  launch, `auth.sign_in.failed` for a failed `/api/auth/sign-in/email` (F-55; the line's
  `reason` says why). These refusals are not in `app_audit_events`, so a spike here (with the
  paired `pre_auth_refusal` log lines) is where a cross-origin probe, a garbage-token flood or a
  credential-stuffing run shows up.
- **`devresponsekit_outbox_delivery_total{outcome,template}`** — incremented once per delivery
  outcome written to an `app_outbox` row (F-27). `outcome` is `sent`, `retry` (a transient failure,
  rescheduled), `failed` (terminal: the provider rejected the mail, the worker ran out of
  attempts, or the drain found an invitation email with no accept link), `expired` (the drain worker failed a row whose one-time link had already died,
  without sending it), `superseded` (the drain worker failed an invitation row unsent because the
  invitation was revoked, resent, accepted or deleted since, F-100: withdrawn mail, no alarm) or
  `logged` (no `EMAIL_PROVIDER`, so nothing was sent). `template` is one of
  the built-in keys (`password_reset`, `email_verification`, `organization_invitation`,
  `test_email`) or `other`. The alert worth having: any `failed` for `password_reset`,
  `email_verification` or `organization_invitation` means users are being told to check an inbox
  that will stay empty; the paired `email_delivery` log line (§1) has the provider status. A
  sustained `expired` means token-bearing mail is queued faster than the cron drains it, and any
  `logged` in production means `EMAIL_PROVIDER` is unset. The admin Email workspace shows the same
  rows one at a time; this counter is what makes a misconfigured sender visible without opening
  it.

  **The worker's outcomes are counted only when the drain runs in the server.** A worker `retry`,
  a `failed` with reason `attempts_exhausted` and every `expired` come only from the drain worker
  (and so does every `superseded`).
  Counters are per-process (see the topology note below), so these reach `/api/metrics` only when
  the drain runs in the server process you scrape: that server's `/api/internal/outbox-drain`
  route, called by a scheduler that sends `Authorization: Bearer <CRON_SECRET>`. The
  `pnpm outbox:drain` script ([docker.md](./docker.md)'s cron / K8s CronJob setup) is a separate
  process that exits after one pass, and its increments exit with it. With that setup, `expired`
  and `attempts_exhausted` stay at zero in this counter whatever happens. Alert on the script's
  output instead: the per-row `email_delivery` lines (`reason` `token_expired` or
  `attempts_exhausted`) and its summary line, `[outbox] claimed=… sent=… retried=… failed=…
  expired=… superseded=…`. Or query `app_outbox`: an expired row is `failed` with an `error`
  starting `token_expired:`, a superseded one with `invitation_superseded:`. Or have the
  scheduler call the route instead of the script. The inline
  outcomes (`sent`, `logged`, and the inline attempts' `failed` or `retry`) always come from the
  server. A sender the provider refuses fails on that first, inline attempt, so the `failed`
  alert above catches it with either setup.

**Security model:**

- **Token-guarded, fails closed.** The endpoint requires `Authorization: Bearer <METRICS_TOKEN>`,
  compared in constant time. With `METRICS_TOKEN` unset the route returns `401` and exposes
  nothing — a deployment that forgets to configure it never leaks metric names, route labels,
  or counts. The response is always `no-store`.
- Treat `METRICS_TOKEN` as a secret (scraper-side only) and keep `/api/metrics` reachable only
  from your monitoring network, not the public internet.

**Scraping:** point Prometheus at the route with a bearer credential, e.g.

```yaml
scrape_configs:
  - job_name: devresponsekit
    metrics_path: /api/metrics
    authorization:
      type: Bearer
      credentials: "<METRICS_TOKEN>"
    static_configs:
      - targets: ["your-app-host:443"]
```

**Topology note:** counters are **per-process**, like the per-actor admin rate limiter
([deployment.md §5](./deployment.md#5-operations--gotchas) says which limiters are shared and
that multi-instance is supported). A long-running multi-instance deployment scrapes each target
and aggregates at the Prometheus layer. On a serverless platform such as Vercel every function
instance keeps its own counters and a scrape reaches whichever instance answers it, so a scrape
there is a sample of one instance, not a deployment total: alert on the structured log lines
instead, such as `shared rate-limit backend unavailable` for a floor that fell back (F-107). A
CLI process (`pnpm outbox:drain`) has its own registry and serves no `/api/metrics`, so anything
it counts is lost when it exits; see the outbox delivery counter above.

## 6. Roadmap — not yet shipped

The signals above cover **logs, errors, audit, health, and a first metrics increment**. The
following are deliberately **not** implemented in 1.0 and are tracked as a post-1.0
observability epic:

- **Metrics — remaining surface.** The endpoint exists (§5) but still lacks the application
  signals: request latency + status by route, database latency, and audit-write failures.
  Outbox delivery shipped with F-27, and failed email/password sign-ins with F-55
  (`…_pre_auth_refusals_total{event_type="auth.sign_in.failed"}`, §5); other auth
  failures (a refused OAuth callback, a bad reset token) have no counter yet.
- **Distributed tracing** — no OpenTelemetry spans / trace propagation across request → DB →
  external provider.
- **Dashboards & alerting** — no shipped dashboards or alert rules; wire your platform's
  tooling to the log/Sentry streams in the interim.
- **SLOs** — availability, latency, error-rate, auth-failure, and (if email is
  production-critical) delivery-latency objectives are not yet defined.

Until these land, incident detection relies on the log stream, `app_audit_events`, optional
Sentry, and the health probes — see the [troubleshooting runbook](./troubleshooting.md)
for the triage flow and playbooks built on exactly those signals.

---

_Next: [Configuration](./configuration.md) · [Deployment](./deployment.md) · [Troubleshooting](./troubleshooting.md)_
