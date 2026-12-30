---
title: Architecture
description: How the system is structured, where the boundaries are, and how a request flows through.
group: General
order: 30
---

# Architecture

_Audience: developers and technical leads. How the system is structured, where the boundaries are, and how a request flows through it._

---

## 1. Overview

DevResponseKit is a **single Next.js 16 application** (App Router) backed by **PostgreSQL**. It is not a microservice mesh — it is a modular monolith where the "services" are libraries under `src/lib/**` and the HTTP surface is a set of route handlers under `src/app/api/**`. Authentication is provided by **Better Auth**, which shares the same Postgres connection pool as the application.

```mermaid
flowchart TB
    subgraph Browser
        WEBUI["React 19 UI<br/>(Server + Client Components)"]
    end
    subgraph Machine["Machine clients"]
        MC["API key / JWT bearer"]
    end

    subgraph Next["Next.js 16 application"]
        direction TB
        PROXY["Edge proxy — src/proxy.ts<br/>cookie sniff + locale routing + CSP nonce (no DB)"]
        subgraph AppRouter["App Router"]
            LAYOUTS["Layouts & Server Components<br/>(secure) layout = authz boundary"]
            ADMINUI["Administrator console<br/>(secure)/app/administrator/**"]
            API["Route handlers — src/app/api/**"]
        end
        subgraph Lib["src/lib/** (the 'services')"]
            AUTHLIB["auth.ts (Better Auth)"]
            ADMINLIB["admin/* (guards, scope, rate limit, audit)"]
            APIAUTH["api-auth/* (keys, JWT, scopes)"]
            SSO["sso / jwt-handoff"]
            EMAILLIB["email (outbox-first)"]
        end
        DB["db/* (Kysely + pg pool)"]
    end

    PG[("PostgreSQL 17")]
    EXT["OAuth providers · Email provider · Sentry (all optional)"]

    WEBUI --> PROXY --> LAYOUTS
    LAYOUTS --> ADMINUI
    LAYOUTS --> API
    MC --> API
    API --> Lib
    LAYOUTS --> Lib
    Lib --> DB --> PG
    AUTHLIB --> DB
    Lib -. optional .-> EXT
```

## 2. Major modules

| Area | Location | Responsibility |
| --- | --- | --- |
| **Routing & pages** | `src/app/[locale]/**` | Localized UI: `(public)`, `(auth)`, `(secure)` route groups + the administrator console. Plus `src/app/(root)/**` for locale-independent entry. |
| **HTTP API** | `src/app/api/**` | Route handlers: Better Auth catch-all, account self-service, navigation, SSO handoff, docs assets, the versioned `/api/v1` machine API, and the `/api/mcp` agent gateway. |
| **Edge proxy** | `src/proxy.ts` | Cheap pre-render redirect + locale routing + per-request CSP-nonce minting (threaded into request/response headers). **Not** the authorization boundary; reads no database. |
| **Authentication** | `src/lib/auth.ts` | Better Auth configuration (providers, plugins, session hooks). |
| **Access context** | `src/lib/auth-status.ts` | `getUserAccessContext()` resolves a user's effective permissions; `decideSecureAccess()` is the pure allow/deny decision. |
| **Authorization primitives** | `src/lib/admin/access-scope.server.ts` | `isSuperadmin`, `resolveOrgScope`, `canAccessOrg`, `canAccessUser` — the single source of truth for tenant boundaries. |
| **Admin guards & helpers** | `src/lib/admin/**` | `requireAdminPermission`, list-query parsing, audit helpers. |
| **HTTP plumbing** | `src/lib/http/**` | The route wrappers (`withAdminRoute`, `withV1Route`), request-id correlation, the first-party and `/api/v1` error envelopes, the origin guard and the rate limiters, shared by every API surface ([§8](#8-http-plumbing-srclibhttp)). |
| **Machine API auth** | `src/lib/api-auth/**` | API-key and JWT issuance/verification, scope catalog and grantability, caller resolution. |
| **SSO handoff** | `src/lib/sso*` / `src/lib/jwt-handoff.server.ts` | One-time signed token issue/verify for cross-subdomain SSO. |
| **Email** | `src/lib/email/**` (outbox-first) | Render → record in outbox → optionally deliver via Resend/Mailgun. |
| **Data layer** | `src/db/**` | Kysely instance + `pg` pool, schema types, migrations, seeds, reset tooling. |
| **i18n** | `src/i18n/**`, `src/messages/*.json`, `src/lib/format/**` | next-intl request config and translations for `en`/`fr`/`es`/`uk`/`pt`/`zh`/`hi`/`ja`. The URL's `/<locale>` segment is the request locale. The request config also carries the signed-in viewer's saved time zone, and the root layout the saved date and number format, to one app formatter used on both server and client (F-37). Client components get only their route group's message namespaces: the locale, `(auth)` and `(secure)` layouts each mount `ClientMessagesProvider` with a scope from `src/i18n/client-messages.ts`, so the public and sign-in pages do not carry the Administrator console's strings (F-123). |
| **UI primitives** | `src/components/**` | shadcn/ui components, the application shell, data grid, navigation. |

> See the [Data Layer section](#5-data-model) and [Developer Onboarding → Project structure](./developer-onboarding.md#5-project-structure) for a directory-level walkthrough.

## 3. Frontend / backend boundaries

This is a **server-first** application:

- **Server Components are the default.** They run on the server, can query the database directly, and never ship their code to the browser.
- **Client Components opt in** with `"use client"` and are used only at interaction boundaries (forms, grids, switchers).
- **Route handlers** (`src/app/api/**`) are the explicit HTTP boundary used by client components, machine clients, and external integrations.

Two consequences worth internalizing:

1. A page component can call `getUserAccessContext()` and query Kysely directly — there is no internal HTTP hop for first-party reads.
2. Mutations and any machine-facing reads go through `/api/**` route handlers, which apply the guards described below.

```mermaid
flowchart LR
    subgraph Server
        SC["Server Component / Layout"]
        RH["Route handler /api/**"]
        SVC["src/lib/** + Kysely"]
    end
    CC["Client Component<br/>(use client)"]

    SC -->|direct call| SVC
    CC -->|fetch| RH --> SVC
    EXTC["Machine client"] -->|HTTP + bearer| RH
```

## 4. Authentication & authorization

### Authentication (Better Auth)

`src/lib/auth.ts` configures Better Auth:

- **Email + password** (always on) and **Google / Microsoft / GitHub OAuth** (each enabled only when its client id *and* secret are present).
- **Plugins:** the built-in `admin` plugin (ban / impersonate / session management), a server-only `ssoSession` plugin (subdomain SSO), a `user-name-guard` plugin (`src/lib/auth-user-name.ts`, F-21) that refuses a name with control, line-break or invisible formatting characters, or over 200 characters, on sign-up and `/update-user` with 400 `INVALID_NAME` (the `user.create.before` / `user.update.before` database hooks bound every other writer, OAuth profiles included), a `response-floor` plugin (`src/lib/auth-response-floor.ts`, F-20) that holds HTTP responses on sign-up, the password-reset request and resend-verification to at least 500 ms so response time does not reveal which addresses have accounts (a rate-limited 429 and a 400 `INVALID_NAME` come back at once; neither depends on the address), a `sign-in-attempts` plugin (`src/lib/auth-sign-in-attempts.ts`, F-55) that gives `/sign-in/email` a per-account budget of 10 attempts per 15 minutes in the shared Postgres limiter, alongside Better Auth's per-IP limit, and logs every failed attempt as a `pre_auth_refusal` line with a keyed digest of the address, and `nextCookies` (must be last).
- **Admin plugin surface:** the plugin's raw HTTP endpoints (`/api/auth/admin/*`) are closed — a global `hooks.before` middleware (`src/lib/auth-admin-surface.ts`) returns 404 for any `/admin/*` request carrying `ctx.request`. The app reaches the plugin only through server-side `auth.api.*` calls (headers, never `request`) made by the guarded `/api/administrator/users/[id]/*` routes, so app RBAC, org scoping, the impersonation escalation guard, rate limits and audit always apply. The same middleware confines an **impersonated** session to `/get-session` and `/sign-out`: every other mounted Better Auth endpoint answers 403, audited against the impersonator (IMP-3, deny-by-default since F-06), which the app's `/api/account/*` guard could not do because they are not app routes. Vendor endpoints the app never calls over HTTP (provider-token readers such as `/get-access-token`, account linking, `/verify-password`, raw `/update-user` / `/update-session`, …) are passed as `disabledPaths` and answer 404 for everyone, before the session is checked and so without an audit row; a security test classifies every endpoint the real instance mounts, so a Better Auth upgrade cannot add one silently. See [Administrator console §8.1](./admin-manager.md#81-users).
- **Sessions:** rolling ~8-hour sessions refreshed on activity. Three bounds end a session however active it is: `SESSION_ABSOLUTE_LIFETIME_HOURS`, when set, from its creation; one hour for any impersonation session, whether or not that variable is set (F-08); and `SSO_SESSION_LIFETIME_HOURS` (default 8) for a session an SSO handoff opened, whose token names the application (F-82). A session past any of them is refused and deleted both by `getCurrentSession` and, over HTTP, by the same `hooks.before` middleware on every Better Auth endpoint but `/sign-out` (401, F-54); an endpoint that serves a signed-out caller, such as a sign-in or an emailed link, deletes it and then proceeds signed out. Trusted origins come from `NEXT_PUBLIC_APP_URL`, `BETTER_AUTH_URL`, and `ADMIN_TRUSTED_ORIGINS`.
- **Provisioning hook:** on sign-up (email/password) or first login (OAuth), an `app_users` row is provisioned and linked to the Better Auth user via `better_auth_user_id`. The hooks resolve the target organization's runtime sign-up policy to decide the initial status and whether email verification is required — the `user.create.before` hook (verification) and `user.create.after` provisioning (placement, activation) resolve that organization with one shared precedence (scoped-sign-in hint → email-domain binding → `default`), so a waiver can only come from the org the account lands in. A policy-waived verification is stamped with a distinct server-only user field (`emailVerificationWaived`) that domain auto-approval never accepts as proof. A live invitation activates the account in the inviting org. The `app_users` row and its membership are written in one transaction, so an account never exists without its membership, and a concurrent provisioning of the same identity (a double-submitted sign-in) converges on the rows the first one wrote instead of failing (F-95). See [Sign-up Policy](./auth-signup-policy.md).

Better Auth uses the **same `pg` pool** as the app (`src/db/database.ts`) — there is no separate ORM.

### Authorization: the three-tier model

Authorization is an **application-layer** concern layered on top of authentication (the three-tier decision **ADR-0001**, documented in full under [Access-control design decisions](#access-control-design-decisions) below).

```mermaid
flowchart TB
    A["Authenticated user"] --> B{"Holds 'superuser' marker?"}
    B -- yes --> SUPER["SUPER ADMIN<br/>all organizations"]
    B -- no --> C{"Holds any admin.* permission?"}
    C -- yes --> ORG["ORG ADMIN<br/>their single organization only"]
    C -- no --> USER["USER<br/>self only"]
```

The boundary is enforced by four primitives in `src/lib/admin/access-scope.server.ts`, which are the **only** place tenant scope is decided:

| Primitive | Returns | Meaning |
| --- | --- | --- |
| `isSuperadmin(access)` | boolean | Holds the `superuser` marker → bypasses org scoping. |
| `resolveOrgScope(access)` | `{kind:"all"}` \| `{kind:"org", organizationId}` \| `null` | The caller's tenant scope. |
| `canAccessOrg(access, orgId)` | boolean | Whether the caller may touch a given organization. |
| `canAccessUser(access, appUserId)` | Promise\<boolean\> | Whether the caller may touch a given user (membership-based). |

**Design rule:** an out-of-scope resource returns **404, not 403**, so existence is never leaked across tenants.

**Permission resolution** happens in `getUserAccessContext()` (`src/lib/auth-status.ts`): a user's effective permissions for the **active organization** are the **union of directly assigned roles and roles conferred through groups** (ADR-0002), expanded with the full Super Admin set if the `superuser` marker is present in any active membership. The result is memoized per request.

**Only an `active` organization counts (F-09).** Every membership lookup in that resolver, and the helpers built on the same question (`userIsGlobalSuperuser`, the org switcher, the impersonation reach, the invitation lookup), joins `app_organizations` and requires `status = 'active'` (`ACTIVE_ORGANIZATION_STATUS`). A membership in a `pending`, `suspended` or `archived` org therefore resolves as no membership at all, and the secure shell, both admin and v1 guards, the token endpoint, bound API keys and OAuth clients, SSO launch and invitations all inherit that from the one resolver. A `superuser` grant held only in such an org confers nothing. The rank guards are the deliberate exception (`userHoldsSuperuserGrant`, read by `targetOutranksActor` and by the on-behalf credential bound `ownerOutranksActor`), because the grant returns on reactivation. Superadmins can still open and reactivate a non-active org, and suspending the tenant that holds the platform's last superuser grant is refused (REVOKE-2). See [Administrator console §8.2](./admin-manager.md#82-organizations).

**Which membership a session acts in (F-33).** When a user has several memberships in active orgs, the resolver picks one with a single ranked query: an **active** membership first, then the org named by the `active_org` cookie, then the earliest (with the membership id as the tiebreak). Whenever the user has an active membership, the cookie can only choose among those. A membership that is suspended, blocked or pending in one org does not affect the user's access to their other orgs. A non-active membership is used only when the user has no active one, which is what sends them to the blocked or pending-approval screen. Bearer credentials are not re-ranked, so a key or token bound to an org fails closed there (MACHINE-1). See [Administrator console §8.3](./admin-manager.md#83-memberships).

### Request authorization flow

```mermaid
sequenceDiagram
    participant B as Browser
    participant P as Edge proxy (proxy.ts)
    participant L as (secure) layout
    participant H as Route handler
    participant G as requireAdminPermission
    participant DB as PostgreSQL

    B->>P: GET /en/app/administrator/users
    P->>P: cookie present? locale ok?
    alt no session cookie
        P-->>B: 302 → /en/sign-in
    else
        P->>L: render
        L->>DB: getUserAccessContext()
        L->>L: decideSecureAccess(status, membership)
        alt not allowed
            L-->>B: redirect (pending/blocked) 
        else
            L-->>B: render page (permissions loaded)
        end
    end

    B->>H: POST /api/administrator/users (mutation)
    H->>G: requireAdminPermission("admin.users.create")
    G->>G: origin guard (CSRF) + resolve caller
    G->>DB: access context + status checks
    alt denied
        G-->>B: 401/403/404 + audit row
    else
        H->>H: enforceRateLimit(...) → Zod validate
        H->>DB: write + audit event
        H-->>B: 2xx (+ x-request-id)
    end
```

Two layers, two jobs:

1. **`src/proxy.ts`** — a cheap edge check that redirects unauthenticated users away from secure paths and handles locale routing. It does **not** read the database and is **not** the security boundary.
2. **Server guards** — the real boundary. `(secure)/layout.tsx` loads the access context and applies `decideSecureAccess`; admin route handlers call `requireAdminPermission(request, "admin.x.y")`, which additionally runs an **origin (CSRF) guard**, resolves the caller (cookie session or bearer credential), checks status and permission/scope, and writes an audit row on a permission denial. An origin refusal comes before the caller is known, so it is logged and counted rather than audited (F-15 — see [Admin Manager §12](./admin-manager.md#12-audit-model)). The access context keeps a blocked principal's role permissions, so every code path that loads one must apply `decideSecureAccess` itself; `tests/unit/access-status-gate-invariant.test.ts` fails one that does not (I-15).

### Rate limiting

Two stores, chosen by who controls the fan-out. **Pre-auth floors** — where an unauthenticated caller chooses how many instances it hits — consume from a **Postgres-backed bucket** (`src/lib/http/rate-limit-shared.server.ts`, table `app_rate_limits`, migration `0006`; review #98): the token endpoint's two per-IP buckets, global floor and per-session bucket for the Voice session grant, MCP registration's per-IP bucket and global floor, the CSP report sink's per-IP bucket and global floor, the SSO consume endpoint's and a signed-out SSO launch's per-IP bucket (F-19; no global floor, see below), the MCP endpoint's per-IP bucket (F-78; no global floor, see below), and invitation acceptance (per user). Refill-and-consume is one atomic `INSERT … ON CONFLICT DO UPDATE … WHERE … RETURNING`, so N concurrent consumers of one key across any number of instances get exactly the budgeted number of allows. The three routes that pair a per-IP bucket with a global floor take both through `consumeSourceThenGlobal` (`src/lib/http/rate-limit-tiered.server.ts`), which charges the floor only for a request the per-IP bucket admitted: taken first, the floor let one IP whose own requests were refused hold it at zero for every client (F-18). A backend error falls back to the in-process bucket for a 30 s cool-down with a structured warning and a `devresponsekit_rate_limit_shared_fallbacks_total{scope}` increment. An invariant test (`tests/unit/rate-limit-shared-floors-invariant.test.ts`) walks every limiter call under `src/` and fails on an in-memory bucket keyed on the client IP, so no IP-keyed floor can quietly move back into memory, whichever route it is in; it used to check a named list of routes, which is how the two SSO per-IP buckets stayed in memory unnoticed (F-19). Better Auth's own sign-in / password-reset limiter is likewise database-backed (`rateLimit: { storage: "database" }`, review #199).

The SSO handoff's pre-auth budgets (`src/lib/http/rate-limit.server.ts`):

| Budget | Capacity | Refill | Applies to |
| --- | --- | --- | --- |
| `DEFAULT_SSO_CONSUME_LIMIT` | 30 | 1 / sec | `GET`/`POST /api/sso/consume`, per trusted client IP |
| `DEFAULT_SSO_LAUNCH_LIMIT` (signed out) | 30 | 1 / sec | `GET /api/sso/launch` with no session, per trusted client IP |

Behind its limiter, each public endpoint that reads a body before it authenticates (the token endpoint, `/api/mcp`, MCP registration, the CSP sink, the SSO consume POST) reads it through `readBoundedBody` (`src/lib/bounded-body.ts`, F-78): a declared `Content-Length` over the route's cap is refused unread, and an undeclared body stops being read at the cap. The token endpoint, the MCP endpoint, MCP registration and the CSP sink keep their budgets next to their handlers ([design §10.2](./design-api-keys-and-tokens.md#102-rate-limiting) has the token endpoint's), and each capped route keeps its cap there too. The SSO pair deliberately has no deployment-wide floor. It would answer `429` before the handoff token is verified, so it would refuse genuine handoffs exactly like garbage ones, and a few dozen sources each sending at the per-IP rate could hold it at zero and lock every user out of SSO on every satellite. The work it would bound is cheap since F-15: a garbage token costs one signature check and one `pre_auth_refusal` log line, and a signed-out launch only a redirect. The MCP endpoint's per-IP bucket has no floor behind it for the same reason: it answers before the credential is checked, so a floor would refuse genuine agents exactly like an anonymous flood. The token endpoint keeps its floor because its pre-auth work is a credential lookup and a hash verify.

**Authenticated per-actor limits** pass through an in-memory **per-actor token bucket** (`src/lib/http/rate-limit.server.ts`) — the actor already holds a credential, so the fan-out is bounded:

| Budget | Capacity | Refill | Applies to |
| --- | --- | --- | --- |
| `DEFAULT_ADMIN_MUTATION_LIMIT` | 30 | 1 / sec | Standard `POST`/`PATCH`/`DELETE`, and `GET /api/preferences/active-org/apply`, which shares the org switcher's per-user bucket and, once it is empty, redirects without switching (F-105) |
| `DEFAULT_ADMIN_BULK_LIMIT` | 6 | 0.2 / sec | Bulk operations |
| `DEFAULT_ADMIN_EXPORT_LIMIT` | 3 | 0.05 / sec | CSV export |
| `DEFAULT_SSO_LAUNCH_LIMIT` (signed in) | 30 | 1 / sec | `GET /api/sso/launch` with a session, per session user id |
| `DEFAULT_DOCS_ASSET_LIMIT` | 60 | 2 / sec | `GET /api/docs/asset/*` and `GET /api/help/asset/*`, per session user id (I-06) |
| MCP tool calls (`src/app/api/mcp/route.ts`) | 60 | 1 / sec | `tools/call` on `/api/mcp`, per source credential (F-76) |

This per-actor store is in-process (resets on restart, per instance under horizontal scaling) — see [Deployment §5](./deployment.md#5-operations--gotchas) for the topology statement.

**Admin actions that send mail** are the authenticated exception (F-64): the test email, invitation create and resend, and the reset email an admin sends a user. Each token they spend is a mail from the platform's domain, and the provider quota and sending reputation are shared by every tenant, so a per-instance budget there is a per-instance mail cannon. The test email and the invitation routes take their per-actor budget from the shared Postgres bucket; a resend and a reset email also take a per-recipient cooldown from it (one per 10 minutes); and a caller confined to one org is held to a daily budget of 200 such mails per org, counted from the audit rows the four actions write, since the shared bucket holds no window longer than an hour (`src/lib/admin/admin-mail-budget.server.ts`, [Admin Manager §2.5](./admin-manager.md#25-rate-limiting-of-admin-mutations)). Only a caller with cross-org reach chooses the test email's recipient.

### Single Sign-On handoff

Cross-subdomain SSO uses a **one-time, short-lived signed token**, not a shared cookie:

```mermaid
sequenceDiagram
    participant U as User (signed in to hub)
    participant Hub as Hub /api/sso/launch
    participant DB as PostgreSQL (nonces)
    participant Sat as Satellite /api/sso/consume

    U->>Hub: GET /api/sso/launch?applicationId=app
    Hub->>Hub: validate app id shape, rate-limit per principal
    Hub->>Hub: verify session (refuse impersonated) + membership + app access
    Hub->>DB: write one-time nonce (jti, target app id)
    Hub->>Hub: sign JWT (EdDSA + kid, ≤60s, aud=app, targetApplicationId=app)
    Hub-->>U: 302 → satellite /api/sso/consume?token=…
    U->>Sat: GET /api/sso/consume?token=… (rate-limited per IP)
    Sat->>Hub: GET /api/sso/jwks.json (public keys, cached; skipped when self-issuing)
    Sat->>Sat: verify EdDSA signature (by kid), issuer, audience,<br/>expiry + maxTokenAge 60s, targetApplicationId == SSO_HANDOFF_APPLICATION_ID
    Sat->>DB: atomically burn nonce (jti + target app id)
    Sat->>Sat: establish satellite session (ssoSession plugin, token names the app)
    Sat-->>U: 302 → /app/dashboard (token stripped from URL)
```

The handoff JWT is **asymmetric (EdDSA / Ed25519)**: the hub signs with `SSO_HANDOFF_PRIVATE_KEY` and publishes the public half at `/api/sso/jwks.json`; a satellite verifies against that document and holds **no signing material**, so a compromised satellite cannot mint tokens for its siblings (review #5). The key is **independent** from `BETTER_AUTH_SECRET` and from the machine-API key `API_JWT_PRIVATE_KEY`. The token's claims are minimal (`sub`, `email`, `locale`, `targetApplicationId`, `jti`) because it rides in a query string; a satellite resolves membership, roles and permissions from its own store. Destination origins must fall under the configured allow-list. See [Configuration](./configuration.md#single-sign-on-handoff).

Three guards sit around the diagram above:

- **No launch while impersonating.** An impersonated hub session is refused at launch (`403 forbidden_while_impersonating`). The satellite session would carry no `impersonatedBy`, outlive the impersonation cap, escape the tenant confinement that keeps the impersonation escalation guard sound, and be attributed to the target rather than the admin.
- **A bounded satellite session.** The session the consume opens ends `SSO_SESSION_LIFETIME_HOURS` (default 8) after the handoff, however active, so a user blocked on the hub, or whose app was disabled there, goes back through a launch that refuses them. Disabling or deleting the app also deletes the handoff sessions the hub's own `session` table holds, which are a satellite's when it runs on the hub's database (F-82). A satellite fork gets both only once it ports F-82 ([CHANGELOG](../CHANGELOG.md#security-fixes-the-satellite-forks-must-port)).
- **Application-id binding.** `sso_audience` is an admin-typed column; the consumer therefore also requires the token's `targetApplicationId` to equal its own `SSO_HANDOFF_APPLICATION_ID` and burns the nonce only where `target_application_id` matches. The catalog rejects a duplicate audience at registration (`409 audience_taken`), and a UNIQUE index (migration `0005`) closes the race between two concurrent registrations (M-01).
- **Rate limits.** Both endpoints are throttled before any audit row is written — launch per principal, consume per trusted client IP (see [Rate limiting](#rate-limiting)). Consume and a signed-out launch are pre-auth, so their per-IP buckets are shared by every instance, with no deployment-wide floor behind them (F-19); a signed-in launch is limited per user in-process. Below the limit, nothing refused before verification is audited either (F-15): a signed-out launch, and a consume with no token, a token that fails verification, a cross-site confirm POST or an oversize one (F-78), are logged (`kind: "pre_auth_refusal"`) and counted, so an anonymous loop cannot grow the append-only table. A token that verified and is refused afterwards (another application's, already used, its nonce expired or unknown, or no session could be opened) is still audited, each with its own reason (F-85: an expiry is no longer recorded as a replay). A browser sees any refusal as the confirm page's localized failure state rather than JSON ([API → SSO handoff](./api.md#7-sso-handoff-endpoints)).

### Machine API authentication

`/api/v1/**` accepts two bearer credential types, resolved by `src/lib/api-auth/resolve-caller.server.ts`:

| Credential | Format | Notes |
| --- | --- | --- |
| **API key** | `drk_<env>_<random>` | SHA-256 hashed at rest; plaintext shown once. Enabled by `API_KEYS_ENABLED`. |
| **JWT access token** | Standard JWT (EdDSA / Ed25519) | Minted at `/api/v1/auth/token`; public key at `/api/v1/jwks.json`. Enabled by `API_JWT_ENABLED`. |

A credential's authority is the **intersection of its scopes and its owner's permissions** — a credential can never grant more than the person who created it (`src/lib/api-auth/scopes.ts`). Both paths are **off by default**.

### Access-control design decisions

Two load-bearing decisions are referenced throughout the code as **ADR-0001** (three-tier access control) and **ADR-0002** (organization groups). This section is their canonical home — the standalone ADR files have been retired into it. **ADR-0003** records how the kit serves DevResponse Voice, **ADR-0004** how a person lets an outside app act for them, **ADR-0005** how an application makes organizations for its customers, and **ADR-0006** how an organization's plan limits what its people may do.

#### ADR-0001 — three tiers, one boundary module

The `superuser` permission is a **marker**, not a capability: it was seeded but never checked until this decision made it **load-bearing** as the _sole_ explicit bypass of org scoping. The tier is derived from the marker's presence, so existing seed data keeps working:

| Seed role | Tier | Identified by |
| --- | --- | --- |
| `superuser` | SUPERADMIN | holds the `superuser` marker → all orgs |
| `admin.platform` | ORG ADMIN | full `admin.*`, no marker → its one org |
| `admin` | ORG ADMIN (limited) | a subset of `admin.*` |
| `member` | USER | `shell.view` only |

Every tenant-scoped resource is filtered by the column that carries its tenant — API keys, OAuth clients, audit events, and memberships by `organization_id`; users by membership in the org. **Creating, renaming, or deleting an organization** (the tenant entity itself) is SUPERADMIN-only — an org admin manages the _contents_ of their org, not the org record. Three rules keep the boundary airtight:

- An org admin **creating** a tenant resource has its `organization_id` **forced** to their org.
- `[id]` mutations **re-fetch the row, run `canAccessOrg`, and 404 on miss _before_ mutating** — so an out-of-scope write is indistinguishable from a missing row and is never audited as a real action.
- An org admin with **no active membership** resolves to `null` scope and is **denied** — provisioning order matters. A membership in an organization whose own status is not `active` does not count either (F-09).

#### ADR-0002 — groups bundle roles, never permissions

A group is a first-class, **always org-scoped** cohort (`app_groups`, `organization_id NOT NULL` — there are no global groups) that collects users and bundles roles. A user's effective roles for the active org are the **union of direct (`app_user_roles`) and group-conferred (`app_group_memberships → app_group_roles`) roles**, resolved in one query in `getUserAccessContext`; permissions then expand from those roles exactly as before:

```sql
-- effective role ids = direct ∪ via-groups, both scoped to the ACTIVE org
select role_id from app_user_roles
 where app_user_id = :userId and organization_id = :activeOrgId
union
select gr.role_id from app_group_memberships gm
  join app_groups g on g.id = gm.group_id
  join app_group_roles gr on gr.group_id = g.id
 where gm.app_user_id = :userId and g.organization_id = :activeOrgId;
```

The org filter on **both** branches is what keeps groups inside the ADR-0001 boundary. Two invariants make groups add **zero new authority**:

- **Roles only, never permissions.** Groups reference `app_roles`, never `app_permissions` — the blast radius is "a different way to assign existing roles," not a new authority primitive.
- **Privilege-escalation guard.** A group may bundle only roles its own org owns, and bundling a `superuser`-granting role is SUPERADMIN-only — identical to direct role assignment, so a group can never be a backdoor to broader authority than its manager holds.

(Rejected alternatives: _roles-as-groups_ can't answer "who is in Marketing?" or re-point a cohort; _groups-grant-permissions-directly_ would duplicate the role→permission machinery and add a second authority primitive to secure; _nested groups_ are deferred — they'd need cycle detection.)

#### ADR-0003 — DevResponse Voice permissions and tokens

DevResponse Voice is a separate product with its own API and database. It trusts the kit for people, organizations and roles: the kit holds the `voice.*` permissions, mints short-lived Voice tokens carrying them, and answers Voice's lookups. The contract is Voice's token spec, of which the kit keeps a byte-for-byte copy in [contracts/voice](./contracts/voice/README.md) and tests itself against. This record keeps the decisions the spec left to the kit, each taken in its most conservative reading.

**Permissions.**

- The eleven `voice.*` keys are ordinary `app_permissions` rows (migrations `0003` and `0007`), held through roles and groups like any other key, in the spec's order and with its English descriptions (`src/lib/voice/permissions.ts`).
- They are **not** in `ADMIN_PERMISSION_CATALOG`. That list gates the administrator console and is the Platform Administrator role's automatic grant, so a key in it would make someone who may only read calls an org admin of the kit, and would hand the operator keys to every Platform Administrator. The keys are added instead to `SUPERUSER_PERMISSIONS` (a super admin holds every key, as ADR-0001 has it), to `API_SCOPE_CATALOG` (so an API key or OAuth client can be limited to some of them), and, the eight member keys only, to the Platform Administrator role's seed.
- Translations: the catalog stores English only. The kit's own message files carry the eleven descriptions in all eight languages (`administrator.permissions.catalog` in `src/messages/*.json`), and the catalog screen shows a translated description where one exists and the stored one otherwise. Each translation stays within the spec's 200 characters and names the same other keys as the English line.

**The product key** (`voice.enrolments.manage`; the spec's last rule). It lets another DevResponse product's own server, such as AlloPages', open a business's account in Voice. No role gets it from a seed, a migration or a provisioned organization: a super admin gives it to the product's OAuth client, whose creator then holds it by being a super admin. Voice takes it only from the organizations it is configured to trust, so a role that holds it elsewhere opens nothing, and it needs none of the operator keys' placement rules.

**The operator keys** (`voice.ops.read`, `voice.ops.manage`; spec rule 6). They open Voice's `/v1/ops`, which reaches every customer, so:

- Only a super admin at a browser confers them. `conferrablePermissions` leaves them out for everyone else, so the AUTHZ-3 guard on every grant route refuses an org admin or a bearer credential, even one that holds them, and also refuses such a caller removing them.
- They go only on a role of the operator organization, named by `VOICE_OPERATOR_ORG_ID` and never inferred, and never on a global role. With the setting unset, no role can carry them.
- One person at a time: a role carrying either key is never bundled into a group, never offered by an invitation (refused when the invitation is sent and again when it is accepted), and a key is never attached to a role a group already bundles.
- No seed gives them to any role.
- Every refusal writes an `admin.permission.conferral_denied` row with reason `voice_operator_key_placement` and the rule broken in `metadata.problem`, and the 403 body names it in `reason` (`src/lib/voice/operator-keys.server.ts`).

**Tokens** (`src/lib/voice/token.ts`, the token route's `mintVoiceToken`). The kit's token endpoint mints a Voice token when `resource` is Voice's resource, `VOICE_PUBLIC_ORIGIN` followed by `/v1`; with that setting unset no request names it, and the endpoint answers `invalid_target` as for any unknown resource.

- A Voice token is a different token from a kit token, not a kit token with another audience: `aud` is the single string `devresponse-voice`, `sub` is the person's `app_users.id` (the ID the lookups take), `org` is always set, `cid` is `<source>:<id>`, and it lives at most 900 seconds whatever `API_JWT_ACCESS_TTL_SECONDS` says, and never past an API key's own expiry. It is signed with the kit's usual key and published in the same JWKS.
- `scope` is worked out on every grant at mint time, never copied from a credential: the `voice.*` keys the person holds in `org` at that moment, kept only where the credential's stored scopes and the request's `scope` both cover them, with wildcards expanded so the claim holds exact keys in the spec's order. No other kit scope ever appears in it, so a `*` credential yields Voice keys only. A request `scope` naming anything that is not a Voice key is refused as `invalid_scope`, rather than silently dropped.
- The operator keys appear only when `org` equals `VOICE_OPERATOR_ORG_ID`, even for a super admin, who holds every key everywhere.
- A credential not bound to one organization (an API key or OAuth client without `organization_id`) gets `invalid_request`: the spec has no Voice token without `org`.
- **The session grant** (`grant_type=session`) is how the Voice UI, a satellite on the kit's session cookie, gets a token for the signed-in person. It takes the cookie's value in `session_token` and `organization_id`, both form fields, and ignores the request's own `Cookie` header, so a page that can make the browser send the cookie cannot mint with it. It mints Voice tokens only (any other resource is `invalid_target`) and reads the session without extending it. Every refusal is the same 400 `invalid_grant`, so the answer does not tell an unknown session from a banned person: an unknown or expired session, an impersonated one (`impersonatedBy` set, also audited as `token.denied` with reason `impersonated_session`; staff helping a customer use Voice's `DR-Act-As`), a person who is not an active member of an active organization, or a banned one.
- **The connected-app exchange** (`grant_type=urn:ietf:params:oauth:grant-type:token-exchange`, rules 9 and 10) is how Voice's two connectors, the MCP servers at `VOICE_PUBLIC_ORIGIN` + `/mcp/voice` and `/mcp/operator`, act for a person who approved an app such as Claude (ADR-0004). The app's token names the person and nothing more, so Voice sends it here with the platform client's own ID and secret, and gets a Voice token for that person.
  - Only the platform client may exchange. It learns nothing it could not read already: the token still needs the person's approval, and carries the person's keys, not the client's.
  - The app's token must be one this kit's OAuth provider signed for exactly one of the two connectors, unexpired, and the approval must still exist, so disconnecting the app ends the exchange at once instead of after 15 minutes. `cid` is `connected_app:<approval ID>`.
  - Without `organization_id` the kit uses the only organization the person can use Voice in. With several, or none, it answers `organization_required` and lists them, so the connector can ask. Every success lists them too.
  - The operator connector acts in the operator organization only; the organization connector never carries an operator key, so an app approved for everyday work cannot reach other customers, whoever approves it.
  - Every other refusal is the same `invalid_grant`, as for the session grant.
- Every token issued is audited as `token.issued` with its scope, resource and audience, as kit tokens are.

**The platform client and the two lookups** (rule 12; `src/lib/voice/platform-*.ts`, `src/lib/voice/organization-lookup.server.ts`). Voice reads `GET /api/v1/organizations/{id}` and `GET /api/v1/users/{id}` with one OAuth client holding `platform.voice.lookup` and nothing else. **This is the one exception to ADR-0001's rule that a machine credential reaches only its own organization**, so every limit is enforced where it cannot be forgotten, and each has a test:

- The scope is not in `API_SCOPE_CATALOG` and is not a permission, so no API key, no ordinary client and no role can carry it, and it authorizes no permission-checked route. It is matched only literally: a `*` or `platform.*` credential does not reach the lookups.
- The caller resolver refuses any credential carrying it, on every route, unless the route asks for it (`allowPlatformLookup`, passed only by the lookup guard). So the admin console, the account API, the MCP gateway and every route added later turn it away without checking anything themselves.
- The lookup guard admits only a kit v1 token minted from an active OAuth client with no organization whose stored scopes are exactly the one scope, the token's own scope being the same, and whose service user is active and not banned. Every answer, and every refusal once the caller is known, is audited as `voice.lookup`.
- At the token endpoint the client gets kit v1 tokens only: never a Voice or MCP token. A client carrying the scope beside others, or bound to an organization, mints nothing.
- Only a super admin, signed in at a browser and not impersonating, registers it, with no organization and themselves as its service user, so it borrows nobody else's identity and stops when they are suspended or banned. At most one is active (the route, and a partial unique index in `0004`), and its scope can never be changed afterwards: revoke it and register another.
- `GET /api/v1/users/{id}` keeps its admin path; a token claiming the platform scope is sent to the lookup guard instead, which verifies it in full, so a forged claim only meets the stricter check. The platform answer is `{ user: { id, primary_email, display_name } }`, only for an active person with an active membership in an active organization, the only people the lists can name; anyone else is 404.

**The organization lookup** (rules 13 to 15).

- Status: `active` is `active`; `pending`, `suspended` and `archived` are `suspended`; a deleted organization is `deleted`, answered with 200 from `app_deleted_organizations`. 404 is only for an ID the kit never had, a malformed one included.
- Deletions are recorded by a trigger on `app_organizations` (`0004`), so the record commits or rolls back with the deletion whichever code deletes, and the runtime role only reads the table. A second trigger refuses to give a recorded ID to a new organization.
- `owners` are active members holding `voice.credentials.manage` or `admin.users.manage`, `billing_managers` those holding `voice.billing.manage`, `call_readers` those holding `voice.calls.read` or `voice.calls.manage`. Each member is resolved exactly as the kit resolves a request in that organization (`getUserAccessContext` bound to it: direct and group roles, the super admin expansion), and a member the kit would refuse (not active, a blocked membership, banned) is in no list. A super admin who is an active member is in all three.
- An organization that is not `active` answers with three empty lists: its memberships count for nothing in the kit (F-09), so nobody holds anything there. Voice then alerts the operator, as the spec says it does for an empty list.
- Names are cut to the spec's 200 characters, by code point. `sub`, the three lists and `user.id` all carry `app_users.id` (rule 15).

#### ADR-0004 — apps a person approves (the OAuth provider)

Claude, ChatGPT and other outside apps can act for a person after that person approves them on a page of the kit. The app then calls a separate service (a _resource_, usually an MCP server) with a token the kit signed. This is the opposite direction from the machine API: there an administrator sets up a service account, here the owner of an account shares their own access. It is dark unless `OAUTH_PROVIDER_ENABLED` is on.

```mermaid
sequenceDiagram
    participant App as App (Claude, ChatGPT)
    participant Kit
    participant Person
    participant Service
    App->>Kit: /api/auth/oauth2/authorize (client_id, resource, scope, PKCE)
    Kit->>App: fetch the client_id document (allowed hosts only)
    Kit->>Person: sign in, then the approval page
    Person->>Kit: approve
    Kit->>App: one-time code
    App->>Kit: /api/auth/oauth2/token
    Kit->>App: access token (15 minutes) and refresh token
    App->>Service: call with the access token
    Service->>Service: check it with /api/auth/jwks
```

**What is used.** Better Auth's own plugins at the version the kit pins (`@better-auth/oauth-provider`, `@better-auth/cimd`, `jwt`), configured in `src/lib/oauth-provider/plugins.ts`: authorization code with PKCE (S256), rotating refresh tokens, public clients only. Writing the protocol by hand was rejected; so was adding the grant to the machine API's token endpoint, whose tokens stand for service accounts.

**A separate authorization server.** Its issuer is `<BETTER_AUTH_URL>/api/auth`, with its own key and its own discovery document at `/.well-known/oauth-authorization-server/api/auth`. The kit's `/api/v1` and `/api/mcp` refuse its tokens, and no service configured here accepts theirs.

**Decisions.**

- **No registration.** An app is identified by the URL of a metadata document it publishes, and only on a host in `OAUTH_PROVIDER_CLIENT_HOSTS`. There is no registration endpoint and no client secret. The fetch goes to public addresses only and follows no redirect.
- **The environment is the only list of services.** `OAUTH_PROVIDER_RESOURCES` names each service, its scopes and the sentence shown for each scope. A request must name a service (`resource`), so every token has one audience. A service or host taken out of the environment stops at the next token.
- **A person approves every time.** The plugin would skip the page for an app approved before. An app's identity is public and a loopback return address belongs to whichever program holds the port, so a skipped page would hand a code to any program on the person's computer. `prompt=none` is refused for the same reason.
- **The account is checked on every token** (`account-check.server.ts`): the secure shell's rule, active account and membership and no ban. The plugin does not know `app_users.status`, and without the check an app approved before a block kept renewing its access.
- **The approval is read on every token**, so a refresh in flight during a disconnect cannot leave a live refresh token behind.
- **What ends approvals:** the person disconnecting the app, a block or suspension of the account, a password reset or an administrator setting the password, soft delete and erasure. Reactivating does not bring them back.
- **Up to 15 minutes remain.** A service checks a token's signature and asks nobody, so an access token already issued works until it expires. A service that cannot accept that must check with its own data on each call.
- **Only a browser session decides.** Approving and disconnecting go through `/api/account/connected-apps`, which refuses API keys, tokens and impersonated sessions, is rate-limited, and audits `connected_app.approved`, `connected_app.declined` and `connected_app.revoked`. The plugin's own consent and client endpoints are closed (`AUTH_DISABLED_PATHS`).
- **DevResponse Voice does check on each use**: its connectors exchange the app's token here for a Voice token (ADR-0003, "The connected-app exchange"), which re-reads the approval, the account and the person's current permissions.
- **A token names the person by ID only** (`sub` is the Better Auth user ID, `client_id` the app). No name, email or role is in it; a service keeps its own record of what that person may do.

**Tables.** Eight, in `better-auth-schema.sql`, all the plugin's. The kit reads two (`oauthClient`, `oauthConsent`) and writes them only through Better Auth's adapter. `pnpm db:prune` drops refresh tokens that expired or were replaced more than seven days ago.

#### ADR-0005 — organizations an application makes

An application whose customers are organizations, such as AlloPages with one organization per claimed business, makes and keeps them in the kit with one call: `PUT /api/v1/organizations/{id}` (`src/lib/provisioning/`). Products that trust the kit for organizations, such as DevResponse Voice, then find them there.

- **The application decides, the kit holds a copy.** The application chooses the ID and sends the whole state: name, status (`active`, `suspended`, `archived`) and members, each with one of the roles below. A version that grows with every change makes repeats and late older calls harmless. A change that somebody makes to these members in the console is replaced by the next call.
- **It reaches only what it made.** `app_provisioned_organizations` (`0005`) lists those organizations. An ID that belongs to any other organization, or to a deleted one, answers `409`.
- **It never touches an account.** Somebody who is blocked, suspended or banned stays so. A person without an account is left out and named in the answer.
- **Four roles**, made with the organization (`src/lib/provisioning/roles.ts`): `owner` with everything in the organization, `manager` with calls, agents, knowledge and outbound, `staff` with calls and messages, and `billing` with the plan and invoices only. The two from before, `admin` with the four permissions of the seed's Administrator and `member` with the shell only, are still made when a member is sent with one. Whoever is no longer a member loses every role there and the membership becomes `blocked`; the row stays, because deleting it would leave group memberships behind (F-12). Roles an operator adds for somebody who stays are kept, and so is `billing` for whoever holds it beside another of these.
- **One client**, under the rules of Voice's platform client (ADR-0003): the scope `platform.organizations.provision` is not in the catalog and no permission, one active client holds it alone and without an organization, only a super admin at a browser registers it, and the caller resolver refuses it on every other route. Every change is audited as `organization.provisioned`.

#### ADR-0006 — an organization's plan is a role

DevResponse Voice sells tiers, and a tier unlocks features for a whole organization. The tier is therefore a role that the **organization** holds, and it is a ceiling: a person may use such a feature only when a role of their own holds its key **and** the organization's plan role does too.

- **Its own keys**, `voice.plan.<feature>` (`src/lib/voice/plan-permissions.ts`), eight today. No other key depends on a plan, so managing people, seeing invoices and buying a plan always work, also after a plan ended. The existing `voice.*` keys don't fit: `voice.outbound.manage`, for one, also opens general settings.
- **A plan role** is a global role with the key `plan.<tier>.v<version>`, one for each version of a tier's terms, in the ordinary role tables. `app_organization_plans` (`0006`) says which one an organization holds, with Voice's version and an optional end. No row, or an end that has passed, means no plan key.
- **One writer**: `PUT /api/v1/organizations/{id}/plan`, for Voice's billing, under the rules of the two other platform clients (ADR-0003, ADR-0005) with its own scope, `platform.plans.write`. It works for every organization, not only for those that an application made. A version that grows makes repeats and late older calls harmless, a feature this kit doesn't know is left out and named, and every change is audited as `organization.plan_set`. The administrator console shows a plan role and refuses to make, change, copy or delete one, or to give one to a person (`plan_role_read_only`), also to a super admin.
- **One check**, in `getUserAccessContext`, so sessions, API keys, tokens and the applications that read these permissions agree. Super admins and the operator's own organization (`VOICE_OPERATOR_ORG_ID`) are exempt. What the plan holds back is returned beside the permissions (`withheldByPlan`), and only the test of what somebody may **give** counts it (AUTHZ-3, `roleHeldPermissions`): an owner on the free plan can still hand out the owner role. An API key or token gives only what its scopes name, and no scope names a plan key, so for these alone the owner's own permissions decide (`conferrablePermissions`).
- **Voice decides for itself.** It refuses what a tier lacks at once, from its own record (`plan_required`), so a late or missing copy here never gives anybody a feature. The plan keys are not part of the token contract (`docs/contracts/voice/kit-token.json`), and a Voice token doesn't carry them.
- **Roles that existed before** `0006` get the plan keys that go with a Voice permission they already hold, so a tier works for them without a step by hand. Organizations made in the console keep the roles that their administrators make.

## 5. Data model

PostgreSQL accessed through **Kysely** with a shared `pg` pool (`src/db/database.ts`). The schema is provisioned by a **frozen baseline plus append-only migrations**: `src/db/migrations/0001-initial-schema.sql` is the complete, idempotent baseline (FROZEN — `CREATE … IF NOT EXISTS`, so re-running it never alters a provisioned database); further schema changes are added as new numbered `NNNN-*.sql` files. Today there is one, `0002-release.sql`: the seven files `0002-…` through `0008-…` of the 1.x/2.x line, consolidated verbatim on 2026-09-30 (each between `BEGIN folded` / `END folded` banners, so "migration 0005" names a section of it), and the next core migration is `0003`. A database migrated before the consolidation holds the seven old ledger ids instead; the runner records `0002-release.sql` there without running it, and readiness counts the seven as that file (`CONSOLIDATED_CORE_MIGRATIONS`, [Deployment §5](./deployment.md#upgrading-a-database-from-before-the-consolidation)). A lightweight runner (`src/db/migrations/run-migrations.ts`) records applied filenames — with a sha256 checksum of each file's comment-stripped, whitespace-normalised content, verified on every run — in an `app_schema_migrations` ledger and applies each not-yet-recorded file, in lexical order, inside its own transaction, holding a session advisory lock for the whole run so concurrent runners serialise. It runs in two passes: the **core** top-level files, then the **email-template `locales/`** pass — one file per locale, of which the English base `locales/0000-email-templates-en.sql` is ALWAYS applied while the localized files are excludable via `DB_MIGRATE_LOCALES`. (Better Auth's own `better-auth*` files are owned by its tooling and skipped by this runner.) TypeScript types live in `src/db/schema/app-schema.ts`. See [Deployment](./deployment.md).

**Writing a migration** (the rules the tooling enforces):

- **Never edit an applied file.** `0001-initial-schema.sql` and `0002-release.sql` are checksum-pinned in the ledger and in `tests/unit/migration-checksums.test.ts`, and so is each folded section of `0002-release.sql`, against the checksum its original file was ledgered under; a change is a new `NNNN-*.sql`.
- **Scope every system-catalog lookup to this schema.** Several installs can share one database (`DB_SCHEMA`), so `where rel.relname = '<table>'` can match a namesake in a sibling schema. Use `conrelid = '<table>'::regclass` (as `0005` does), a `pg_namespace`/`nspname` join, or `table_schema = current_schema()` — all of which resolve through the runner's pinned `search_path`. `tests/unit/migration-catalog-scoping.test.ts` fails a file that does not (review #88; the one legacy site in the frozen `0001` is a documented exception, unfixable without editing a production-applied file).
- **Stay idempotent** (`IF NOT EXISTS`, `if not exists (select 1 from pg_constraint …)`) — the runner ledgers each file once, but a partially-migrated environment must be re-runnable.
- **Each file gets one transaction on one connection** (`src/db/migrations/apply-migration.ts`): the file's SQL and its ledger row commit together, and a failure rolls both back (review #84, proven in `tests/db/migration-transaction.db.test.ts`).
- **Hold locks briefly.** Every lock a file takes is held until the file commits, and the runner starts each file with `set local lock_timeout` (default 5 s) and `statement_timeout` (default 10 min), so a statement that waits on a lock fails the file instead of stalling the table's traffic behind it (F-94). Split `ADD CONSTRAINT … NOT VALID` and `VALIDATE CONSTRAINT` across two files (in one file the pair is not online, as in `0005`), and build a large table's index `CONCURRENTLY` by hand before the file that declares it, then confirm `pg_index.indisvalid` before the file runs (a failed build leaves an invalid index that `if not exists` skips). See [Deployment §5](./deployment.md#5-operations--gotchas).

**Schema:** every table — the `app_*` tables **and** the Better Auth vendor tables — is deployed into one schema, **`auth`** by default, configurable via `DB_SCHEMA` (`src/db/schema-config.ts`). The schema is applied at the **connection level** via `search_path=<DB_SCHEMA>,public`, so all (unqualified) Kysely queries resolve to it with no per-query qualification; the shared extensions (`pgcrypto`, `pg_trgm`) stay in `public`. Setting a different `DB_SCHEMA` per deployment keeps their tables apart with no code changes. That is a naming boundary, not a security one: `search_path` grants and revokes nothing, so isolating deployments from each other takes a Postgres role per deployment with no privileges on the others' schemas; a separate database reached as the same role is no boundary either, since roles are cluster-wide ([Satellite Apps §1.1](./integration-satellite-apps.md#11-when-a-or-b-is-actually-contained)). See [Configuration → `DB_SCHEMA`](./configuration.md#database-postgresql).

```mermaid
erDiagram
    app_organizations ||--o{ app_organization_memberships : has
    app_users ||--o{ app_organization_memberships : belongs_to
    app_organizations ||--o{ app_roles : scopes
    app_roles ||--o{ app_role_permissions : grants
    app_permissions ||--o{ app_role_permissions : in
    app_users ||--o{ app_user_roles : assigned
    app_roles ||--o{ app_user_roles : of
    app_organizations ||--o{ app_groups : owns
    app_groups ||--o{ app_group_roles : bundles
    app_roles ||--o{ app_group_roles : in
    app_groups ||--o{ app_group_memberships : contains
    app_users ||--o{ app_group_memberships : member
    app_users ||--o{ app_api_keys : owns
    app_users ||--o{ app_audit_events : actor
```

| Domain | Tables |
| --- | --- |
| Identity & org | `app_users`, `app_organizations`, `app_organization_memberships`, `app_provider_organizations`, `app_deleted_organizations` (ADR-0003), `app_provisioned_organizations` (ADR-0005), `app_organization_plans` (ADR-0006) |
| Sign-up policy & invitations | `app_organization_auth_settings`, `app_organization_invitations` |
| RBAC | `app_roles`, `app_permissions`, `app_role_permissions`, `app_user_roles` |
| Groups (ADR-0002) | `app_groups`, `app_group_roles`, `app_group_memberships` |
| SSO / enterprise apps | `app_enterprise_applications`, `app_sso_handoff_nonces` |
| Machine credentials | `app_api_keys`, `app_oauth_clients`, `app_revoked_tokens` |
| Messaging & audit | `app_email_templates`, `app_outbox`, `app_audit_events` |
| Localization | `app_user_locale_preferences` |
| Shared rate-limit buckets (0006) | `app_rate_limits` — the pre-auth floors' token buckets, one row per key; Better Auth's sign-in limiter uses its own `rateLimit` table |
| Migration bookkeeping | `app_schema_migrations` |
| Better Auth (vendor-owned) | `user`, `session`, `account`, `verification` |

The application tables link to Better Auth's `user` table logically via `app_users.better_auth_user_id` (no hard FK across the boundary).

## 6. State management

- **Server state** is the database, read directly in Server Components or via route handlers. There is no global client data store for server data.
- **Client UI state** is local component state, plus **React Hook Form + Zod** for forms. No client state library is used; the theme choice is the only preference kept in `localStorage`.
- **Active organization** is persisted via a cookie and read server-side so permission resolution reflects the chosen tenant.

## 7. Important design patterns

| Pattern | Where | Why |
| --- | --- | --- |
| **Single source of truth for scope** | `access-scope.server.ts` | One place decides tenant boundaries; enforced by a CI invariant test (`tests/unit/admin-route-scope-invariant.test.ts`) that fails the build if an admin route handler doesn't call a scope primitive (checked per exported method, F-127). |
| **Permissions as data** | `src/lib/admin/permissions.ts` | The catalog is defined once and shared by seed and runtime, so it cannot drift. |
| **404-not-403** | `canAccessOrg` / handlers | Out-of-scope resources are indistinguishable from non-existent ones. |
| **Outbox-first email** | `src/lib/email/**` | Every message is recorded before delivery; delivery failures never break the calling flow. |
| **Request correlation** | `request-id.server.ts` + audit + Sentry | One `x-request-id` ties a response, its audit rows, and any error event together. |
| **Uniform list envelope** | `list-query.server.ts` | Admin/v1 list endpoints share pagination, sorting, filtering, and response shape. |
| **Guard-returns-response** | `requireAdminPermission`, `requireAccountUser` | Guards return either a typed grant or a ready-to-send `NextResponse`, keeping handlers linear. |
| **Frozen baseline + append-only migrations** | `0001-initial-schema.sql` + numbered `NNNN-*.sql` (today: `0002-release.sql`, the former `0002`–`0008` consolidated) via `run-migrations.ts` | Idempotent baseline is frozen and safe to re-run; further changes are append-only numbered files applied once each and tracked (id + normalised sha256 checksum) in the `app_schema_migrations` ledger under an advisory lock. Email templates live in `locales/` (en base always applied). |

## 8. HTTP plumbing: `src/lib/http`

_Moved on 2026-09-30 (advisory I-13 of the 2026-09-22 review). Before that, these modules lived in `src/lib/admin/`, `src/lib/api-auth/` and `src/lib/`. Only the historical reports and `CHANGELOG.md` still name the old paths._

The pieces every route handler relies on, whichever surface it serves, live in one directory. The administrator console, the first-party routes (`/api/account`, `/api/preferences`, `/api/invitations`, SSO) and `/api/v1` all take the request id, the envelopes, the origin guard and the limiters from here, not from `src/lib/admin/`.

| Module | What it owns |
| --- | --- |
| `route-handler.server.ts` | `withAdminRoute`, `withV1Route`, `withMcpRoute` and `withClientRegistrationRoute` (F-29, A-12). Each mints the request id before the handler, stamps it on every response, and turns a throw into its surface's 500 envelope. `tests/unit/route-request-id-invariant.test.ts` fails any handler that is neither wrapped nor listed, with a reason, in its `EXEMPT` map. |
| `request-id.server.ts` | `getOrCreateRequestId`: the `x-request-id` of one request, memoised per request. |
| `errors.server.ts` | The first-party envelope, `adminErrorResponse` / `adminJsonResponse`. The names keep their `admin` prefix: the first-party routes use them too, and renaming them would touch every call site a second time. |
| `problem.ts` | The `/api/v1` `application/problem+json` envelope, `problemResponse`. |
| `origin-guard.server.ts` | `checkTrustedOrigin`, the CSRF guard for unsafe methods on cookie-authenticated requests. |
| `rate-limit.server.ts` | The in-process token bucket, the admin, SSO and docs budgets ([§4](#rate-limiting)), and the 429 with its denial metric and audit sample. |
| `rate-limit-shared.server.ts` | The Postgres-backed bucket behind the pre-auth floors (`app_rate_limits`, migration `0006`). |
| `rate-limit-tiered.server.ts` | `consumeSourceThenGlobal`, which takes a per-IP bucket before its global floor (F-18). |

These stay where they are:

- `src/lib/request-id.ts`: the edge-safe normaliser that the proxy and `instrumentation.ts` import. It is not `server-only`.
- `src/lib/trusted-origins.ts`.
- `src/lib/bounded-body.ts`.

### 8.1 How it moved

The move changed no behaviour. Each file was moved with `git mv`, so its history follows it. One codemod then rewrote every string that names a moved module: static imports, `vi.mock` / `vi.doMock`, `import()`, `vi.importActual` and `typeof import()` specifiers, and the paths in comments and docs. That includes the comment in migration `0006`, which is safe because the ledger checksum ignores comments (`normalizeMigrationSql`).

No re-export shim was left at an old path. A shim leaves two specifiers for one module, and a `vi.mock` of one does not mock imports of the other, so a test would silently run against the real module. Import and mock these modules by their `@/lib/http/…` paths. A branch that was open during the move, or a satellite fork that copies a kit file after it, applies the same rewrite:

| Old path | New path |
| --- | --- |
| `lib/admin/{errors,request-id,origin-guard}.server` | `lib/http/{same}.server` |
| `lib/admin/{rate-limit,rate-limit-shared,rate-limit-tiered}.server` | `lib/http/{same}.server` |
| `lib/api-auth/problem` | `lib/http/problem` |
| `lib/route-handler.server` | `lib/http/route-handler.server` |

These places name the files by path, so a later move must update them in the same change:

- **Scanners**, which fail loudly on a stale path. `route-request-id-invariant.test.ts` matches the wrapper's import specifier. `rate-limit-shared-floors-invariant.test.ts` names the shared limiter's specifier and the tiered helper's path, which it builds from separate `"lib", "http"` segments, so a text search for the path misses it. `admin-audit-organization-invariant.test.ts` keys the limiter's `administrator.rate_limited` platform row on `lib/http/rate-limit.server.ts`, and scans `lib/http` so that write stays in the scan.
- **Config.** The per-file coverage floor on `origin-guard.server.ts` in `vitest.config.ts` stops applying if its glob goes stale, with no error. The Stryker `mutate` list, `scripts/check-mutation-floors.mjs` and the `paths` filter in `.github/workflows/mutation.yml` name the same file. `tests/unit/mutation-scope.test.ts` fails when those three and `docs/testing.md` disagree.

### 8.2 What is still coupled

- **`rate-limit.server.ts` is not generic.** It charges an impersonated request to the human behind it (`humanActorFor`, F-07). It lazily imports `audit.server` to write `administrator.rate_limited`. It also holds the admin, SSO and docs budget constants. So `src/lib/http` depends on impersonation and audit. Moving the policy constants and the admin denial audit back into `src/lib/admin` is a follow-up with behaviour to pin, and was not part of the move.
- **`route-handler.server.ts`** imports `InvalidListQueryError` from `src/lib/admin/list-query.server.ts`, so a malformed list query answers the surface's 400 rather than a 500 (F-63). It also imports the MCP error shape from `src/lib/mcp/protocol.ts` for `withMcpRoute`.

### 8.3 Still open

**Route definitions.** Grow the wrappers into `defineAdminRoute({ permission, rateLimit, body }, handler)` and `defineV1Route(...)`. The wrapper would then own four steps: the guard call, the limiter, JSON parsing with Zod validation, and the 429.

This changes behaviour route by route. Today, 42 route files call `request.json()` themselves, at 53 call sites, and they answer a malformed body in different ways:

- 47 answer the admin `400 invalid_body`.
- 5 answer the v1 `400 invalid_request`.
- 1 treats a malformed body as `{}`.

The order of the guard, the limiter and the body parse also decides which refusal a caller sees and which audit row is written. Migrate one route family at a time, behind the existing invariant tests. Once the last family has moved, add a scanner that fails on any `request.json()` outside the wrappers.

**Typed linting.** This step never depended on the move. Turn on `parserOptions.projectService` for the `.ts` and `.tsx` files, together with `@typescript-eslint/no-floating-promises` and `@typescript-eslint/no-misused-promises`. Leave out the `.mjs` configs and scripts: `allowJs` is off, so they are not in the TypeScript project.

A probe on 2026-09-29 ran these two rules over the 1,081 files in `src/` and `tests/` in about 33 s:

- 4 floating promises, all async fetch IIFEs inside a `useEffect`: `admin-list.client.ts`, `_group-roles-editor.tsx`, `_roles-using-sheet.tsx` and `_role-permissions-editor.tsx`.
- 58 async JSX event handlers. Exempt these with the usual option, `checksVoidReturn: { attributes: false }`.
- 1 in `src/db/migrations/apply-migration.ts`: pg-pool's `onConnect`, which it awaits.

Apart from that migration pool, nothing in a route handler or in server-only code is flagged today. The value of the rules is keeping it that way.

---

_Next: [Developer Onboarding](./developer-onboarding.md) to get the project running and start contributing._
