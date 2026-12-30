---
title: Configuration
description: Every environment variable, the config files, and how local differs from production.
group: General
order: 50
---

# Configuration

_Audience: developers and DevOps. Every environment variable, the config files, and how local differs from production. The authoritative template is [`.env.example`](../.env.example)._

---

## 1. How configuration is loaded

- Environment variables are read from the process environment. Locally, copy `.env.example` to `.env`. `dotenv` is available for scripts; Next.js inlines `NEXT_PUBLIC_*` at build time.
- Server-side variables are validated in `src/lib/env.ts` — several features **fail fast at boot** if misconfigured (e.g. `API_JWT_ENABLED` without a signing key, or an email provider without its credentials). "At boot" is literal (F-26): the Node boot hook (`register()` in `src/instrumentation.ts`) parses the whole schema before the server serves a request, so `next start` and the Docker image exit with code 1, and on Vercel every server-rendered page and API route of that deployment fails, readiness included. Before F-26 the parse ran on the first request that needed a value, so an instance with an invalid variable started, passed its health checks and then answered 500 on every page that touched auth. `next build` still never fails on the environment (it parses placeholders, [Deployment §3](./deployment.md#3-vercel-project--environment)). The boot error names each invalid variable **and the rule it broke** (never its value), so a variable held in write-only storage can still be diagnosed. `GET /api/health/ready` re-checks the schema and answers **503 `config_invalid`**, logging only the invalid variable names (`kind: "config-invalid"`), for a runtime where the hook did not stop the server.
- **Origin-valued variables are checked at boot (F-22).** `BETTER_AUTH_URL`, `SSO_HANDOFF_ISSUER`, `API_JWT_ISSUER`, `MCP_DISPATCH_BASE_URL`, `MAILGUN_BASE_URL` and every `ADMIN_TRUSTED_ORIGINS` entry must be an `http://` or `https://` **origin**: scheme, host and optional port, with no path, query, fragment or credentials. `httsp://…`, `ftp://…` and `https:/host` all fail. Under `NODE_ENV=production` (which includes every Vercel preview) they must use `https://` unless the host is loopback (`localhost`, `127.0.0.1`, `[::1]`); that exception is what keeps `next build` and CI's `next start` green. The two issuers are compared as exact strings by whoever verifies the token, so `SSO_HANDOFF_ISSUER` and `API_JWT_ISSUER` must be written exactly as the origin, in lowercase with **no trailing slash**. The others tolerate a trailing slash, because the app trims it, or re-parses the value, wherever it builds a URL from them. One use is as written: with `API_JWT_ISSUER` unset, `BETTER_AUTH_URL` becomes the JWT `iss` character for character, so leave its slash off too if anything outside this app verifies those tokens. `COOKIE_DOMAIN`, when set, must be `BETTER_AUTH_URL`'s host or a parent domain of it, must not be a public suffix, and must be written as `example.com` or `.example.com` with no trailing dot, because it reaches the browser exactly as written. The Ed25519 private keys (`SSO_HANDOFF_*` and `API_JWT_*`) are shape-checked by the schema (`x` and `d` each 43 unpadded base64url characters), and the Node boot hook (`register()` in `src/instrumentation.ts`) imports each one and checks that `x` is `d`'s public half, so a key that cannot be used stops the server from starting.
- `NEXT_PUBLIC_*` values are **embedded in the client bundle** at build time — never put secrets in them.

## 2. Environment variables

### Application

| Variable | Required | Default (example) | Controls |
| --- | --- | --- | --- |
| `NODE_ENV` | No (defaults to development) | `development` | Standard Node environment; `production` for deploys. |
| `NEXT_PUBLIC_APP_NAME` | no | `DevResponse Enterprise` | Display name in the UI. |
| `NEXT_PUBLIC_APP_URL` | yes | `http://localhost:3000` | Public origin; trusted origin, inlined at build. |
| `NEXT_PUBLIC_PRODUCTION_HOST` | no | `app.devresponse.com` | Production host; also seeds the SSO origin-suffix default. |
| `NEXT_PUBLIC_DEFAULT_LOCALE` | no | `en` | **Informational only — NOT read at runtime.** The canonical default lives in `src/config/i18n-config.ts`; editing this does not change behavior. |
| `NEXT_PUBLIC_SUPPORTED_LOCALES` | no | `en,fr,es,uk,pt,zh,hi,ja` | **Informational only — NOT read at runtime.** The canonical locale list lives in `src/config/i18n-config.ts`; editing this does not change behavior. |
| `TZ` | no | the host's (UTC on Vercel) | The deployment's time zone, an IANA name. It is what **System default** means in account Preferences: signed-out pages, and users who saved no zone, see every time in it, on the server and in the browser alike (F-37). Honoured by `next start` and the Docker image; a platform that reserves `TZ` keeps its own (UTC). |

#### `app_users.preferred_locale` is constrained on WRITE, tolerant on READ

Every write path for a user's preferred locale — the admin create form and
`POST /api/administrator/users`, `PATCH /api/administrator/users/{id}`,
`POST /api/v1/users`, and the self-service preference routes — validates the
value against `locales` in `src/config/i18n-config.ts` through the one shared
`preferredLocaleSchema` (`src/lib/validation/users.ts`). An unsupported value
such as `fr-CA` or `xx` is rejected with a 400; before review #71/#80 the
admin and v1 paths accepted any 2–10 character string and stored it verbatim.

The column itself is plain `text` with no CHECK constraint, and **existing rows
are deliberately left alone**: no migration rewrites them and no read rejects
them. The UI never renders from this column (the URL's `/<locale>` segment is
the request locale, F-37), and the email sender falls back to the default
locale for a value it has no template for, so such a row keeps working — it
simply cannot be saved again as-is; the next edit must pick a supported locale.
Operators who want to normalise historical rows can do so with a one-off
`UPDATE`; nothing in the app requires it.

Adding a locale to `locales` widens every write path at once — there is no
second list to update.

### Authentication (Better Auth)

| Variable | Required | Controls |
| --- | --- | --- |
| `BETTER_AUTH_SECRET` | **yes** | Signing secret for sessions. Use ≥32 random bytes. Rotating it invalidates all sessions. |
| `BETTER_AUTH_URL` | **yes** | Origin where `/api/auth/*` is reachable. Must match the browser origin. Also the base origin baked into links in outbound emails — verification, password reset, and invitation accept links. An http(s) origin, `https://` in production unless loopback (§1); a trailing slash is tolerated. |
| `ADMIN_TRUSTED_ORIGINS` | no | Extra comma-separated trusted origins for Better Auth and the admin origin guard (the app's own origin is always trusted). Each entry must be an http(s) origin, `https://` in production unless loopback (§1). |
| `COOKIE_DOMAIN` | no | Parent domain for the session cookie (e.g. `.devresponse.com`). **Unset = host-only cookie (per-app isolation — the safe default).** Set only for co-trusted shared-`auth`-schema satellites (Option C), on the primary **and** every satellite alike — see [Satellite Apps §5](./integration-satellite-apps.md#5-option-c-in-detail--shared-auth-schema). Once set, the browser sends this session cookie to **every** host under the domain, A/B handoff satellites included, so an A/B satellite there is no longer contained ([Satellite Apps §1.1](./integration-satellite-apps.md#11-when-a-or-b-is-actually-contained)). When set, it must be `BETTER_AUTH_URL`'s host or a parent domain of it, and a registrable domain rather than a public suffix such as `.com` or `.co.uk`. Write it as `example.com` or `.example.com`: one optional leading dot, no trailing dot (`example.com.` is a valid DNS name, but a browser drops the cookie), no surrounding spaces. The app refuses to boot otherwise: a browser silently drops such a cookie, so every sign-in would appear to succeed and sign nobody in. |
| `SESSION_ABSOLUTE_LIFETIME_HOURS` | no | **Absolute** session lifetime in hours, measured from session **creation** (ASVS V3 absolute timeout). **Unset = no cap — the shipped default, unchanged.** Sessions here are *rolling* (an 8-hour window refreshed after 15 minutes of activity), so an actively-used session — including a stolen cookie — never ages out by itself. Set e.g. `168` (7 days) or `336` (14 days) to force a re-authentication regardless of activity; a session past the cap is reported as absent by `getCurrentSession()` and its row is revoked, so browser guards redirect to sign-in and cookie-authenticated `/api/v1` calls 401. Better Auth's own `/api/auth/*` endpoints refuse it too: every one but `/sign-out` (which still signs out) deletes the row and answers 401 `SESSION_EXPIRED`, so `/get-session` no longer rolls it forward and `/change-password` or the session endpoints no longer serve it (F-54). The endpoints that serve a signed-out caller (sign-in, sign-up, the password-reset and verification requests and their emailed links, the OAuth callback) delete the row and then proceed signed out, so a correct password or a link is not refused because of it. Max `8760`. Independently of this variable, an **impersonation** session is refused and revoked the same way, on both paths, one hour after it was created (F-08, docs/admin-manager.md §19), and a session an **SSO handoff** opened ends `SSO_SESSION_LIFETIME_HOURS` after the handoff (F-82, [below](#single-sign-on-handoff)). |

### Database (PostgreSQL)

| Variable | Required | Controls |
| --- | --- | --- |
| `DATABASE_URL` | **yes** | Primary connection string. Use a **direct/unpooled** endpoint by default; a **pooled** endpoint additionally needs `DB_SEARCH_PATH_VIA_OPTIONS=0` + an `ALTER ROLE` (see the pooler note below). Do **not** add `?schema=…` — it is ignored by `pg`/Kysely; the schema is set via `DB_SCHEMA` (below). |
| `DATABASE_TEST_URL` | for tests | The database `pnpm test:db` runs against; the suites receive it as their `DATABASE_URL`. Unset or empty: they use `DATABASE_URL`. Either way a host that is not local is refused before a connection is opened ([Testing §3](./testing.md#the-db-backed-suites-database)). It needs the migrations, not a seed. The app never reads it. |
| `DB_TEST_ALLOW_REMOTE` | no | Set `1` to let `pnpm test:db` run against a database whose host is **not local** (`localhost` / `127.0.0.1` / `::1` / `0.0.0.0` / none). Off by default, and `CI` does not lift it: the suites create and delete users and organizations and briefly change the platform sign-up policy. Use it only for a disposable database. |
| `DB_SCHEMA` | no | Schema **all** tables (app + Better Auth) are deployed into. Default `auth`. Applied at the connection level as `search_path=<DB_SCHEMA>,public`; extensions (`pgcrypto`, `pg_trgm`) stay shared in `public`. Set a different value per deployment to keep their tables apart. It is a `search_path`, not a permission boundary: a deployment whose role can reach another schema reads and writes it with a qualified name, so separating deployments for security takes a role per deployment with no privileges on the others' schemas. A separate database is not enough on its own: roles are cluster-wide, so one reached as the same role is no boundary ([Satellite Apps §1.1](./integration-satellite-apps.md#11-when-a-or-b-is-actually-contained)). Must be a plain SQL identifier. |
| `PGPOOL_MAX` | no | Max pool connections (default 10). |
| `PG_CONNECT_TIMEOUT_MS` | no | Connection acquisition timeout (default 5000). |
| `PG_STATEMENT_TIMEOUT_MS` | no | Per-statement server-side ceiling (default 30000). Sent as a startup parameter, so it is **only sent while `DB_SEARCH_PATH_VIA_OPTIONS` is on** — on a pooled endpoint set the equivalent `ALTER ROLE` instead (pooler note below). |
| `PG_IDLE_IN_TX_TIMEOUT_MS` | no | Idle-in-transaction server-side ceiling (default 30000). Same startup-parameter caveat as `PG_STATEMENT_TIMEOUT_MS`. |
| `DB_SEARCH_PATH_VIA_OPTIONS` | no | Whether to send per-connection settings as libpq **startup parameters**: `search_path` (the `options` field) **and** the two `PG_*_TIMEOUT_MS` ceilings above (default **on**). Set to `0` only on a **transaction-pooling** endpoint, which rejects startup parameters — with `0` **none** of the three is sent; see the pooler note below. |

> **Schema & connection poolers:** by default each connection sets `search_path` via the libpq `options` **startup parameter**, and `statement_timeout` / `idle_in_transaction_session_timeout` the same way (`pg` places them in the startup packet). A **transaction-pooling** endpoint (Neon's pooled host, PgBouncer transaction mode, some Supabase tiers) **rejects startup parameters** — every connection fails with `08P01 unsupported startup parameter in options: search_path`. To run against one: **(1)** make all three server-side role defaults the pooler honors (a least-privilege login made by `pnpm db:runtime-login` already has them, [Deployment §8](./deployment.md#8-least-privilege-runtime-role-optional-recommended)) — `ALTER ROLE <app_role> SET search_path = auth, public; ALTER ROLE <app_role> SET statement_timeout = '30s'; ALTER ROLE <app_role> SET idle_in_transaction_session_timeout = '30s';` (`30s` matches the code defaults; mirror any `PG_*_TIMEOUT_MS` override) — and **(2)** set `DB_SEARCH_PATH_VIA_OPTIONS=0` so the app stops sending the rejected parameters (review #20). Migrations/seeds/reset always use the **direct** (non-pooled) endpoint (they need the parameter, plus DDL + advisory locks the pooler can't do): both migrators refuse a pooled `DATABASE_URL` before connecting, and refuse to migrate when the session's `search_path` does not resolve to `DB_SCHEMA`, so leave `DB_SEARCH_PATH_VIA_OPTIONS` unset for them (DEP2, [Deployment §5](./deployment.md#5-operations--gotchas)).

### Social login (all optional — a provider activates only when both id and secret are set)

Google, Microsoft (Entra ID), and GitHub sign-in. Each provider is independent: it activates only when **both** its id and secret are present. Unlike SSO these are **not** boot-validated — a missing pair just leaves that provider inactive. The sign-in and sign-up pages render a button only for each **configured** provider; when none are set the social section (and its "or" divider) is omitted entirely.

| Variable | Controls |
| --- | --- |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | Google OAuth. |
| `MICROSOFT_CLIENT_ID`, `MICROSOFT_CLIENT_SECRET` | Microsoft Entra ID OAuth (multi-tenant work/school accounts). |
| `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | GitHub OAuth. |

> **Redirect / callback URL — register this in every provider's console.** The path is fixed by Better Auth; the origin is your **`BETTER_AUTH_URL`**:
>
> ```
> <BETTER_AUTH_URL>/api/auth/callback/<provider>
> ```
>
> `<provider>` is literally `google`, `microsoft`, or `github` — e.g. `http://localhost:3000/api/auth/callback/google` (local) or `https://app.example.com/api/auth/callback/google` (production). Register one callback per origin you run; add the local **and** production URLs. Values are read at boot — **restart** after changing them.

#### Google — [Google Cloud Console](https://console.cloud.google.com/) → APIs & Services → Credentials

1. Create or select a project, then configure the **OAuth consent screen**: user type _External_ for public sign-up, an app name and support email. The default `email` / `profile` / `openid` scopes are all this app needs. While the screen is in _Testing_ only listed test users can sign in — **Publish** it for general availability.
2. **Create credentials → OAuth client ID → Web application**.
3. Under **Authorized redirect URIs**, add `<BETTER_AUTH_URL>/api/auth/callback/google`.
4. Copy **Client ID** → `GOOGLE_CLIENT_ID` and **Client secret** → `GOOGLE_CLIENT_SECRET`.

#### Microsoft (Entra ID) — [Microsoft Entra admin center](https://entra.microsoft.com/) → App registrations

Wired as **multi-tenant** (`tenantId: "organizations"`): any Entra work/school account can sign in; personal Microsoft accounts are excluded. It asks for `openid profile email` only (F-150): not `offline_access`, so Entra issues no refresh token, and not Microsoft Graph `User.Read`, so the registration needs no API permission beyond those and no profile photo is fetched.

1. **New registration.** Under **Supported account types** choose _Accounts in any organizational directory (multitenant)_.
2. Add a **Redirect URI** of platform **Web** = `<BETTER_AUTH_URL>/api/auth/callback/microsoft` (during registration or later under **Authentication**).
3. From the app's **Overview**, copy **Application (client) ID** → `MICROSOFT_CLIENT_ID`.
4. **Certificates & secrets → New client secret** → copy the secret's **Value** (not its _Secret ID_) → `MICROSOFT_CLIENT_SECRET`. Client secrets **expire** — record the expiry and set a rotation reminder.

#### GitHub — [Settings → Developer settings → OAuth Apps](https://github.com/settings/developers)

1. **New OAuth App** (personal, or an organization's OAuth Apps for an org-owned one).
2. **Homepage URL** = your `BETTER_AUTH_URL`; **Authorization callback URL** = `<BETTER_AUTH_URL>/api/auth/callback/github`.
3. Copy **Client ID** → `GITHUB_CLIENT_ID`.
4. **Generate a new client secret** → copy it immediately → `GITHUB_CLIENT_SECRET`. A GitHub OAuth App allows only **one** callback URL — use a separate app per environment.

> **Identity only: no provider token is kept (F-150).** Social sign-in is used to identify the person, nothing more, so the access, refresh and ID tokens a provider issues are never stored (`databaseHooks.account`, `src/lib/auth-provider-tokens.ts`); Better Auth's endpoints that would hand them out are not mounted either. Migration 0007 cleared the ones earlier builds stored ([Deployment, Migration 0007](./deployment.md#migration-0007)). A feature that needs to call a provider API on the user's behalf would have to opt back in deliberately (and should then set Better Auth's `encryptOAuthTokens`).

> **After sign-in.** A social sign-up still runs through the organization's signup policy — approval mode and allowed methods — exactly like an email sign-up. Only a GitHub sign-up whose address GitHub reports verified is also placed by an email-domain binding; a Google or Microsoft one is not. See [`auth-signup-policy.md` §4](auth-signup-policy.md#4-which-organization-governs-a-sign-up).

> **Account linking requires a VERIFIED provider email.** When a social sign-in matches an existing local account by email, the accounts are linked only if the provider asserts the address is **verified** (`trustedProviders` is deliberately empty — no provider is exempt from this check, which blocks nOAuth-style takeover via attacker-controlled Entra tenants). Google and GitHub report verification for normal accounts, so linking just works. Entra ID often **omits** the `email_verified` claim, in which case a Microsoft sign-in cannot link into an existing email/password account and is rejected; the user can keep signing in with their password, and a tenant that needs Microsoft linking should emit a verified-email optional claim (e.g. `email_verified` / `verified_primary_email`). The **local** account's address must be proven too: an account created under a verification-waived sign-up policy, or by an org admin (not a superadmin) with a password, is refused provider linking until its owner completes a password reset (F-03, see [Sign-up Policy §9](./auth-signup-policy.md#9-security-notes)).

### Single Sign-On handoff

> **Required at boot for every deployment.** Despite the "SSO" name, `src/lib/env.ts` validates `SSO_HANDOFF_ISSUER`, `SSO_HANDOFF_AUDIENCE_PREFIX`, and `SSO_HANDOFF_APPLICATION_ID` **unconditionally** (`.min(1)`). The app **fails fast at boot** if any is missing — even on a deployment that never uses SSO. Set all three everywhere. When SSO is unused, the audience prefix and application id can be any placeholder, but `SSO_HANDOFF_ISSUER` must still be an http(s) origin (F-22): use this deployment's own `BETTER_AUTH_URL`. A non-URL placeholder such as `unused` now fails boot, because `/api/sso/consume` is mounted on every deployment and would otherwise 401 every handoff. The signing key (`SSO_HANDOFF_PRIVATE_KEY`) is **optional** and belongs on the **issuer only**.

> **Asymmetric since review #5.** Handoff tokens are **EdDSA (Ed25519)**-signed by the issuer's private JWK and verified by consumers against the issuer's public key set at **`GET <SSO_HANDOFF_ISSUER>/api/sso/jwks.json`**. A consumer (satellite) holds **no signing material** — the former fleet-wide symmetric `SSO_HANDOFF_JWT_SECRET` is gone, so a compromised satellite can forge no handoff token for its siblings. Whether it is contained otherwise depends on its database and cookie domain ([Satellite Apps §1.1](./integration-satellite-apps.md#11-when-a-or-b-is-actually-contained)).

| Variable | Required | Controls |
| --- | --- | --- |
| `SSO_HANDOFF_ISSUER` | **yes (at boot)** | `iss` claim of handoff tokens — the **issuer's origin URL** (e.g. `https://app.example.com`). Consumers fetch the issuer's public keys from `${SSO_HANDOFF_ISSUER}/api/sso/jwks.json`, so it must be a URL. Write it **exactly** as the origin: `https://` in production (loopback excepted), lowercase, no path and **no trailing slash**. The issuer stamps it into every token and each satellite compares `iss` with its own copy character for character, so `https://app.example.com/` or a typo such as `httsp://…` would break every handoff. Both fail boot (F-22), and the signer refuses to sign under such a value. |
| `SSO_HANDOFF_AUDIENCE_PREFIX` | **yes (at boot)** | Audience is built as `<prefix>:<applicationId>`. |
| `SSO_HANDOFF_APPLICATION_ID` | **yes (at boot)** | This deployment's application id — it MUST equal the `id` of the enterprise-application row registered on the issuer. The consumer requires the token's `targetApplicationId` claim to equal it (in addition to the `<prefix>:<id>` audience check) and burns the nonce only for that id, so a token minted for another registered app is never accepted here; the value is never derived from the Host header. |
| `SSO_HANDOFF_PRIVATE_KEY` | no (issuer only) | Ed25519 **private JWK** (JSON string) that signs handoff tokens (`alg: EdDSA`). Set it **only on the issuer**; consumers verify against the published JWKS. Unset ⇒ `/api/sso/launch` answers `503 sso_not_configured` (audited) while `/api/sso/consume` keeps working. **Checked at boot** when present: the schema requires a `kty: OKP`, `crv: Ed25519` JWK with a 32-byte `x` and `d`, and the Node boot hook imports it and requires `x` to be `d`'s public half, so a truncated or corrupted key fails boot rather than the first launch (F-22). **Must differ** from `API_JWT_PRIVATE_KEY` — the two are independent trust domains. **Only on the issuer, enforced (F-80):** with the key set, `SSO_HANDOFF_ISSUER` must name this deployment's own origin (`BETTER_AUTH_URL`'s), or the Node boot hook refuses to start and the signer refuses to sign — otherwise a satellite holding a copy of the key would sign handoffs every sibling accepts. |
| `SSO_HANDOFF_KID` | no | Fixed `kid` for the handoff key; defaults to the JWK thumbprint (so it changes with the key material). |
| `SSO_HANDOFF_PREVIOUS_PRIVATE_KEY` / `SSO_HANDOFF_PREVIOUS_KID` | no | Zero-downtime rotation: the **previous** private key (public half stays published + accepted) while tokens minted under it expire (≤60s). See the rotation steps below. The key is checked at boot the same way as the current one. |
| `SSO_HANDOFF_TTL_SECONDS` | no | Token lifetime (default 60). Values above 300 are rejected at boot, and the signer **clamps the effective TTL to ≤60s** (`SSO_HANDOFF_MAX_TTL_SECONDS`), so a handoff token never outlives its nonce row. The **verifier independently enforces** the same ceiling (`maxTokenAge: 60s`, 5s clock tolerance), so a signer that failed to clamp gains nothing. |
| `SSO_SESSION_LIFETIME_HOURS` | no (default `8`) | On a **consumer**: hours a session opened by an SSO handoff lives, measured from the handoff, however active (F-82). Past it, `getCurrentSession()` and every Better Auth endpoint but `/sign-out` refuse and delete the session, as for `SESSION_ABSOLUTE_LIFETIME_HOURS`, and the user goes back through a launch, which re-checks their access and the app on the issuer. It is always on: 8 is the revocation lag the satellite docs promise, and a handoff session used to roll forever. Only sessions a handoff opened are affected (their token names the application, `sso.<id in hex>.…`). Max `8760`; `0`, a negative or a fractional value fails boot. Disabling or deleting the enterprise app on the issuer also deletes, at once, the handoff sessions its own session table holds (a consumer on the issuer's database), see [Admin Manager §8.7](./admin-manager.md#87-enterprise-applications). |
| `SSO_ALLOWED_ORIGIN_SUFFIXES` | **yes in production** (to register apps) | Comma-separated allow-list of host suffixes a registered enterprise-app origin may use (`devresponse.com,partner.example`). **Every entry must be a registrable domain** — at least one label beyond its public suffix, checked at boot against the Public Suffix List (ICANN + private sections, via `tldts`): a bare TLD (`com`) or a public-suffix entry (`co.uk`, `github.io`) **fails boot**, because it would let an org admin register a token-harvesting origin anyone can obtain under it. **Unset in production ⇒ fails closed**: no origin can be registered (`origin_not_allowed`) and a warning is logged at boot — there is no host-derived fallback there. Outside production (dev/test) an unset value is derived from `NEXT_PUBLIC_PRODUCTION_HOST` as its registrable domain (`app.example.co.uk` → `example.co.uk`), and the literal `localhost` is tolerated for the local satellite rig. |

**Generating the handoff key** (the issuer only — `jose` is already a dependency):

```bash
node -e "import('jose').then(async j=>{const {privateKey}=await j.generateKeyPair('EdDSA',{extractable:true});console.log(JSON.stringify(await j.exportJWK(privateKey)))})"
```

Paste the printed JSON as `SSO_HANDOFF_PRIVATE_KEY`. Only the public half is ever served (`/api/sso/jwks.json` strips `d`). **Rotation without downtime:** generate a new key, move the current value to `SSO_HANDOFF_PREVIOUS_PRIVATE_KEY`, set the new one as `SSO_HANDOFF_PRIVATE_KEY`, deploy; consumers pick the new `kid` up from the JWKS automatically (jose refetches on an unknown `kid`), and tokens minted seconds before the deploy still verify under the previous key. Remove `SSO_HANDOFF_PREVIOUS_PRIVATE_KEY` once the ≤60s window has passed. Satellites need **no change** during a rotation.

### Reverse proxy / limits

| Variable | Default | Controls |
| --- | --- | --- |
| `CLIENT_IP_SOURCE` | `xff` | Which request header the client IP is read from (F-17). `xff`: `TRUSTED_PROXY_COUNT` hops from the right of `X-Forwarded-For`, falling back to `X-Real-IP` only when no `X-Forwarded-For` arrived. `x-real-ip`: **only** `X-Real-IP`. Any other value names **one** header to read alone, such as `cf-connecting-ip`, `true-client-ip` or `fly-client-ip`. A header source ignores `X-Forwarded-For` and `TRUSTED_PROXY_COUNT` for the client IP (the request-id check below still counts `X-Forwarded-For` entries). Case-insensitive. A value that is not a single header name, or that names `x-forwarded-for` (use `xff`), `x-drk-client-ip` or `forwarded`, **fails boot**. Unset in production outside Vercel logs one warning at boot. The header you name must be one your edge **overwrites**, see [Choosing the client-IP source](#choosing-the-client-ip-source). Sentry's server and edge configs never send the header you name ([Observability §3](./observability.md#3-redaction--scrubbing-policy)). |
| `TRUSTED_PROXY_COUNT` | 1 | Number of trusted proxies/CDNs. For the client IP it is used only when `CLIENT_IP_SOURCE` is `xff` (the default): the client IP for rate-limit keys is taken this many hops from the right of `X-Forwarded-For` (falling back to `X-Real-IP` when there is no chain), then normalized (see below). Governs **both** the app's own limiters **and** Better Auth's built-in sign-in / password-reset limiter and `session.ipAddress` — see below. It is also read (weakly — see below), whatever `CLIENT_IP_SOURCE` says, when deciding whether to reuse an inbound `x-request-id` (review #99/#224). |
| `ADMIN_EXPORT_MAX_ROWS` | 100000 | Hard row cap for a single CSV export; the file is marked truncated past the cap. A positive integer: any other value (`-1`, `2.5`, `0`, `abc`) **fails boot**, and blank means unset (F-109). |

**One client-IP derivation.** The app computes the trusted client IP with the
`CLIENT_IP_SOURCE` / `TRUSTED_PROXY_COUNT` rule above and **always overwrites** the private request
header `x-drk-client-ip` (set when a trustworthy IP exists, removed otherwise)
before Better Auth sees a request. Better Auth is configured to read **only** that
header (`advanced.ipAddress.ipAddressHeaders` in `src/lib/auth.ts`), so its limiter
keys on the same hop the app trusts: a client cannot inject the header to land in
another user's bucket or forge `session.ipAddress`, and a multi-hop chain (CDN +
load balancer) no longer collapses every request into Better Auth's shared
`no-trusted-ip` bucket (review #35). The header is stamped at every point Better
Auth reads it, so no route depends on the proxy matcher covering it:

- `src/proxy.ts` stamps it on page renders and on `/api/auth/*` (defence in depth);
- the `/api/auth/[...all]` route re-derives it in the handler itself;
- every server-side `auth.api.*` call — SSO consume (`createSsoSession`), the
  admin wrappers (`impersonateUser`, …), session reads, account updates — passes
  its headers through `withTrustedClientIp` (`src/lib/client-ip.ts`), which returns a
  stamped **copy** rather than trusting `request.headers` or `next/headers()`.

**The selected hop is normalized once, in `getClientIp` (F-16).** Every consumer
(the audit row's `ip_address`, an API key's `last_used_ip`, the limiter keys, the
`x-drk-client-ip` header and the IP the MCP gateway forwards) starts from the same value:

- a port is stripped from `a.b.c.d:port` and `[v6]:port`, the shapes a load
  balancer that appends the source port produces (Azure App Service and
  Application Gateway, for example). A bare IPv6 address cannot carry a port, so
  `2001:db8::1:80` is read as an address;
- the value must pass Node's `net.isIP`. IPv6 is written in canonical form and an
  IPv4-mapped address (`::ffff:203.0.113.5`) becomes the IPv4 address;
- anything else, such as `x`, `unknown`, a hostname or an IPv6 zone id, counts as
  **no trustworthy IP**: the audit column stores `NULL`, the request lands in the
  shared `anon` / `no-trusted-ip` bucket, and the header is removed. Before this,
  the raw value reached the `inet` columns, and the audit INSERT failed with
  `22P02` after the audited change had committed (a 500 and no audit row);
- the app's limiter keys an **IPv6 client by its /64** (`ip:2001:db8:1:2::/64`), so
  rotating addresses inside the prefix a subscriber was given does not create new
  buckets. That is also Better Auth's default `ipv6Subnet`, so both limiters group
  the same clients. Only the limiter keys use the /64. The audit row, the API-key
  stamp and the header keep the full address.

For an IPv4 client, the session's `ipAddress` and the audit row for the same
event therefore hold the same address. For an IPv6 client, the audit row holds
the full address and the session holds the /64 Better Auth keys on, written out
in full (`2001:0db8:0001:0002:0000:0000:0000:0000`).

Do **not** add `x-forwarded-for` back to `ipAddressHeaders`: Better
Auth trusts a single-value header verbatim, which lets a client rotate buckets
where the edge sets no chain. When no IP can be trusted, requests share one
bounded bucket (`anon` in the app, `no-trusted-ip` in Better Auth) — fail closed,
never fail open.

**The correlation id reads the same header — with far less to show for it.** An
inbound `x-request-id` is honoured only when the value is a UUID **and** the
forwarded chain shows at least `TRUSTED_PROXY_COUNT` entries; otherwise the server
mints its own (`src/lib/request-id.ts`, review #99/#224). Be precise about what
that second condition is worth, because it is **not** a provenance check:

- the UUID check is the one that matters — it keeps control characters, markup and
  multi-kilobyte blobs out of log lines, Sentry tags and `app_audit_events`;
- `X-Forwarded-For` is client-supplied, so **any caller satisfies the chain
  condition by sending one extra header**, and behind a real edge (Vercel, any LB)
  it is true for 100% of requests. Next.js also fills the header from the socket
  when a request arrives without one (`??=`, see
  [Choosing the client-IP source](#choosing-the-client-ip-source)), so every
  request that reaches a route handler carries at least one entry. At the default
  `TRUSTED_PROXY_COUNT=1` the condition therefore rejects nothing there, and at a
  higher count it rejects only a chain shorter than the count, such as a request
  that went around one of the proxies. It stops nobody who is trying;
- consequently a **request id is a correlation aid, never an identity**: a client
  can pin or collide the request id that appears in the `x-request-id` header,
  logs, Sentry and `app_audit_events.request_id` (a non-unique column). Never
  authorize, rate-limit, or de-duplicate on one, and when investigating treat
  two rows sharing an id as a hint, not a fact;
- a front door that tags requests does keep end-to-end correlation, as long as it
  also sets `X-Forwarded-For`. Where forged ids would be unacceptable, the id must
  be authenticated at the edge (a signed/secret header the origin verifies) or
  minted server-side unconditionally — neither is implemented here;
- this check always counts `X-Forwarded-For` entries, whatever `CLIENT_IP_SOURCE`
  says. Behind an edge that sets no chain (nginx that sets only `X-Real-IP`, for
  one), the chain is still there: the edge's own address, which Next filled in, or
  whatever the client sent. With the default `TRUSTED_PROXY_COUNT=1` an inbound
  UUID is therefore still reused.

#### Choosing the client-IP source

The app never sees the TCP peer. Next.js gives route code no socket address,
and it fills `X-Forwarded-For` from the socket only when the request arrived
**without** that header (`??=`), so a value the client sent is kept as is. Every
per-IP decision therefore trusts the header `CLIENT_IP_SOURCE` names: Better
Auth's sign-in / reset limiter, the app's limiters, `session.ipAddress`, the audit
`ip_address` and an API key's `last_used_ip`. That header must be one **your edge
writes over whatever the client sent**. If it is not, a client picks its own
address: a fresh sign-in bucket on every request (unlimited password guessing)
and a forged IP on every audit row and session (F-17).

| Topology | Set | The edge must |
| --- | --- | --- |
| Vercel | nothing (`xff`, `TRUSTED_PROXY_COUNT=1`) | nothing: Vercel's edge overwrites `X-Forwarded-For` |
| One reverse proxy or load balancer that appends to or overwrites `X-Forwarded-For` (nginx `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`, most cloud load balancers) | `CLIENT_IP_SOURCE=xff` | also overwrite or strip `X-Real-IP` |
| CDN + load balancer, both appending | `CLIENT_IP_SOURCE=xff`, `TRUSTED_PROXY_COUNT=2` | the same, and accept traffic only from the CDN |
| nginx that sets only `X-Real-IP` (`proxy_set_header X-Real-IP $remote_addr;`) | `CLIENT_IP_SOURCE=x-real-ip` | nothing more: that directive overwrites the header, and `X-Forwarded-For` is ignored |
| A CDN that sets its own header (`CF-Connecting-IP`, `True-Client-IP`, `Fly-Client-IP`) | `CLIENT_IP_SOURCE=cf-connecting-ip` (or the header your CDN sets) | be the only way in: where the origin is reachable around the CDN, a client sends that header itself |
| **Nothing in front**: the app's port published straight to clients (`docker run -p 3000:3000` or compose `ports:` with no proxy before it) | no value makes this safe | **not supported** for per-client limits: every header the app could read is one the client sends. Put a reverse proxy from the rows above in front |

- Under `xff`, `X-Real-IP` is read only when no `X-Forwarded-For` arrived, and a
  client arranges that by omitting it. So the edge must also **overwrite or strip**
  a client-sent `X-Real-IP`.
- A header source is read alone. A missing, repeated or malformed value counts as
  no trustworthy IP (the shared `anon` / `no-trusted-ip` bucket), never as a reason
  to try another header.
- A value that is not a single header name fails boot, and so do `x-forwarded-for`
  (a list the client can extend, so use `xff`), `x-drk-client-ip` (the header the
  app stamps **from** this setting) and `forwarded` (RFC 7239's structured list).
  A misspelt but valid header name cannot be detected: it reads a header nobody
  sets, and every client shares one bucket. After a deploy, check that a fresh
  session's `ipAddress` is your own address.
- `x-drk-client-ip` is always overwritten or removed by the app, so the edge does
  not have to strip it.
- **Boot warning.** With `NODE_ENV=production`, outside Vercel, an unset
  `CLIENT_IP_SOURCE` logs one `warn` line at startup (`kind: "client-ip-source"`).
  Any valid value, `xff` included, records that you checked the edge and silences
  it.

### Email

| Variable | Controls |
| --- | --- |
| `EMAIL_PROVIDER` | `resend` \| `mailgun` \| unset. **Unset = outbox-only** (recorded, never sent) — the default for dev/CI. |
| `EMAIL_FROM` | From address/name: `no-reply@your-domain` or `App <no-reply@your-domain>`. The default, `DevResponse <no-reply@localhost>`, suits the outbox-only mode only. **In production with `EMAIL_PROVIDER` set the server refuses to boot** unless it is set to a sender on a public domain: not `localhost`, `*.local`, `*.localhost`, `*.test`, `*.internal`, `example.com`/`.net`/`.org`, an IP address or a single-label host. With Mailgun it must also share `MAILGUN_DOMAIN`'s registrable domain (`no-reply@example.org` or `no-reply@mg.example.org` with `MAILGUN_DOMAIN=mg.example.org`), since Mailgun signs as that domain and a From elsewhere fails DMARC. A sender that passes but is not verified with the provider still fails at the provider; that shows up per delivery in the log and metrics ([observability.md §5](./observability.md#5-metrics)). Development, tests, `next build` and a production deployment with no provider are unaffected (F-27). |
| `RESEND_API_KEY` | Resend API key (when provider = resend). |
| `MAILGUN_API_KEY`, `MAILGUN_DOMAIN`, `MAILGUN_BASE_URL` | Mailgun config (use `https://api.eu.mailgun.net` for EU). `MAILGUN_BASE_URL` must be an http(s) origin with no path (the client appends `/v3/…` itself), `https://` in production (§1); a trailing slash is tolerated. |
| `CRON_SECRET` | Shared secret the scheduler presents (as `Authorization: Bearer …`) to the `/api/internal/*` cron entrypoints: `outbox-drain` (retries `pending` outbox rows on a serverless host with no long-running `pnpm outbox:drain` process, then runs the data-retention prune that `pnpm db:prune` runs elsewhere) and `mcp-registration-reap` (expires stale pending MCP self-registrations; see the MCP section). The route **fails closed** when unset (an empty value counts as unset). Validated by the env schema: when set it must be **at least 32 chars** or the server refuses to boot — a short guessable value can never silently enable the endpoint. Vercel Cron attaches it automatically when the env var is set; see `vercel.json` + [deployment.md](./deployment.md#7-ci). |
| `OUTBOX_DRAIN_LIMIT` | Max outbox rows processed per `pnpm outbox:drain` run (default 100). The serverless `/api/internal/outbox-drain` route uses the library default of 50 instead. |

### Machine API credentials (both paths DARK by default)

The machine API (`/api/v1`) is the bearer-authenticated surface for scripts, services, and integrations — as opposed to the cookie-session admin console. It offers **two independent credential paths**, and **both are off by default**. They are separate switches, not an either/or choice: enable whichever you need (or both). Until you do, `/api/v1` answers `401` to every credential — that dark-by-default posture is intentional.

#### The two paths at a glance

| | **API keys** | **JWT access tokens** |
| --- | --- | --- |
| Enable with | `API_KEYS_ENABLED=1` | `API_JWT_ENABLED=1` **and** a signing key |
| Server-side setup | none beyond the switch | generate an Ed25519 signing key (below) |
| The bearer looks like | `drk_live_…` (opaque) | `eyJ…` (a signed EdDSA JWT) |
| Where the credential comes from | minted per-user **at runtime** (console / API) | **exchanged for** at `POST /api/v1/auth/token` |
| Lifetime | long-lived (until revoked or its optional expiry) | short (default **900 s**, capped ≤ 1 h, and never past the source API key's own `expires_at`) |
| How the server checks it | SHA-256 **hash lookup in the DB**, every request | **signature check** against the public JWKS, plus one primary-key read confirming the key/client it was minted from is still active |
| Revoked by | revoking or rotating the key | revoking or rotating the key/client it was minted from (`cid` claim) — outstanding tokens die on the next request |
| Best for | the simplest setup: CLIs, cron, low-to-moderate volume | high-throughput services, third-party verifiers, or handing a short-lived down-scoped token to another process |

Both paths resolve to the **same authority model**: a credential's effective access is the **intersection of its scopes and its owner's live permissions** — it can never exceed the authority of whoever created it. Enabling a path does not grant anyone new powers; it only opens a way to authenticate as an existing principal.

#### Path 1 — API keys (the simple path)

1. Set **`API_KEYS_ENABLED=1`**. That is the entire server-side setup — there is **no key material to generate**.
2. **Mint a key.** This is the "key" for this path — a per-user credential created at runtime, *not* an environment variable:
   - **Admin console** → your API keys → **create**, or
   - `POST /api/v1/me/api-keys` (name + optional scopes/expiry).

   The `drk_…` plaintext is shown **once** — only its SHA-256 hash is stored — so capture it immediately. Losing it means minting a new one.
3. Use it directly as the bearer: `Authorization: Bearer drk_live_…`.

`API_KEY_ENV_TAG` stamps the prefix (`drk_live_…` vs `drk_test_…`) so you can tell environments apart at a glance; `API_KEY_DEFAULT_TTL_DAYS` sets the console's default expiry (unset = never expire, and the UI warns you). A key's `last_used_at` is deliberately coarse — see `API_KEY_USAGE_TOUCH_INTERVAL_SECONDS` below.

#### Path 2 — JWT access tokens (the stateless path)

1. Set **`API_JWT_ENABLED=1`** *and* provide **`API_JWT_PRIVATE_KEY`**. The app **fails to boot** if the switch is on without a key (validated in `src/lib/env.ts`), so you cannot half-enable it. It also fails to boot when `API_JWT_PRIVATE_KEY` or `API_JWT_PREVIOUS_PRIVATE_KEY` is set but does not import as an Ed25519 private key (a truncated value, a stray quote, an `x` from another key). Before F-22 such a key booted, and then every token failed with a generic 401.
2. **What the "signing key" is.** JWTs here are **EdDSA / Ed25519** — an *asymmetric* keypair, which is the crux of the difference from API keys:
   - the **private** half (`API_JWT_PRIVATE_KEY`, an Ed25519 JWK JSON string) stays on the server and **signs** tokens;
   - the **public** half is derived from it automatically and published at **`GET /api/v1/jwks.json`**, so any client or resource server verifies a token by its **signature alone** — no call back to this app. That statelessness is the entire reason to use JWTs.

   (This keypair is deliberately separate from `SSO_HANDOFF_PRIVATE_KEY`, the Ed25519 key behind the subdomain SSO handoff — same algorithm, **different key, different audience, different purpose**, and the env schema refuses one JWK doing both jobs.)
3. **Generate the signing key** — an Ed25519 private JWK, using `jose` (already a dependency):

   ```bash
   node -e "import('jose').then(async j => { const {privateKey}=await j.generateKeyPair('EdDSA',{extractable:true}); console.log(JSON.stringify(await j.exportJWK(privateKey))) })"
   ```

   Paste the printed JSON as `API_JWT_PRIVATE_KEY`. Treat it like any private key: never commit it, keep it in a secret store, and rely on the fact that only its public half ever leaves the server (via JWKS).
4. **Getting a token.** Clients never hold the signing key. They exchange an existing credential at `POST /api/v1/auth/token`, which returns a short-lived JWT:
   - `grant_type=api_key` validates a `drk_…` key — so this grant **also requires `API_KEYS_ENABLED=1`**;
   - `grant_type=client_credentials` validates a registered OAuth client (`client_id` / `client_secret`).

   A `scope` parameter can **down-scope** the token to a subset of the credential's scopes. Use the returned `access_token` as the bearer exactly like a `drk_…` key.

`API_JWT_ISSUER` / `API_JWT_AUDIENCE` set the `iss` / `aud` claims; `API_JWT_KID` pins the key id (otherwise it is the JWK thumbprint, which changes automatically with the key); `API_JWT_ACCESS_TTL_SECONDS` sets the lifetime (≤ 3600). To **rotate with zero downtime**, move the current key to `API_JWT_PREVIOUS_PRIVATE_KEY` and set a new `API_JWT_PRIVATE_KEY`: both public halves stay in JWKS during the overlap, so tokens minted before the swap keep verifying until they expire — then drop the previous key.

#### Which path should I enable?

- **A CLI, a cron job, or a single backend at low-to-moderate volume** → **API keys only**. It is the simplest path, there is nothing to generate: set `API_KEYS_ENABLED=1` and mint a key.
- **A high-throughput service, a third-party resource server that should verify tokens locally, or a need to hand a short-lived, down-scoped token to another process** → **also enable JWTs**. Signature verification via JWKS avoids a per-request DB lookup and lets verifiers you don't control validate tokens offline.
- **Both** is a common, valid combination: the long-lived API key is the *root* credential a human manages, and callers exchange it for short-lived JWTs at `POST /api/v1/auth/token`. Remember the `api_key` grant needs **both** switches on.
- **Neither** (the default) keeps `/api/v1` fully dark — the right choice until you actually have a machine consumer.

**Verify after enabling:** `GET /api/v1/jwks.json` should return your public key rather than `{"keys":[]}` (the tell-tale sign the JWT path is off or missing its key), and `curl /api/v1/me -H "Authorization: Bearer <key>"` should return `200` with your identity and effective scopes. A `401` with a valid-looking key almost always means the relevant switch isn't set on that deployment.

#### Full variable reference

| Variable | Controls |
| --- | --- |
| `API_KEYS_ENABLED` | Enable API-key auth (`1`/`true`). |
| `API_KEY_ENV_TAG` | `live` \| `test` — stamped into `drk_<tag>_…`. |
| `API_KEY_DEFAULT_TTL_DAYS` | Default key expiry (empty = never expire; UI warns). Recommended on every deployment, and essential if you issue keys to third parties: a key minted from a stolen session is revoked by a password reset only if the owner resets (F-10) — [api-security §3](./api-security.md#3-operator-playbook--granting-access-safely). The default stays unset, so choosing it is an operator decision. |
| `API_KEY_USAGE_TOUCH_INTERVAL_SECONDS` | Minimum seconds between two `last_used_at` stamps for the same key (default `60`, max `86400`). The stamp is coarse "is this key still in use?" telemetry — the audit trail is `app_audit_events` — so it is throttled rather than written on every request. Lower it for finer granularity at the cost of one write per key per interval; `0` writes on every request (the pre-throttle behaviour). |
| `API_JWT_ENABLED` | Enable JWT access tokens (`1`/`true`). |
| `API_JWT_ISSUER` | `iss` claim (defaults to `BETTER_AUTH_URL`; an empty value counts as unset). When set, an http(s) origin written exactly, with **no trailing slash**, because verifiers compare `iss` as an exact string (§1). |
| `API_JWT_AUDIENCE` | `aud` of tokens minted for the v1 machine API — the default when a token request omits `resource` (e.g. `devresponse-api`). A request with `resource=<BETTER_AUTH_URL>/api/mcp` mints that identifier as `aud` instead (RFC 8707); the allow-list is derived from `BETTER_AUTH_URL`, not configurable. |
| `API_JWT_PRIVATE_KEY` | Ed25519 private JWK as a JSON string. **Required** when JWT enabled. Imported at boot when set. |
| `API_JWT_KID` | Key id (defaults to the JWK thumbprint). |
| `API_JWT_PREVIOUS_PRIVATE_KEY` | Verify-only previous signing key (the prior `API_JWT_PRIVATE_KEY`) kept during a rotation overlap — its public half stays in JWKS so tokens minted before the rotation keep verifying until they expire. Never used to mint; remove once that window drains. Imported at boot when set: a bad previous key breaks the whole key set, including tokens from the current key. |
| `API_JWT_PREVIOUS_KID` | The previous key's `kid` — only needed when the deployment pins a fixed `API_JWT_KID` (otherwise the thumbprint matches automatically). |
| `API_JWT_ACCESS_TTL_SECONDS` | Token lifetime (default 900, ≤3600). |

For the request/response shapes and the scope catalog see [api.md](./api.md); for the full credential design (minting, `jti` revocation, key rotation) see [design-api-keys-and-tokens.md](./design-api-keys-and-tokens.md).

### DevResponse Voice

The kit issues the tokens and answers the lookups DevResponse Voice uses (ADR-0003 in [architecture.md](./architecture.md#adr-0003--devresponse-voice-permissions-and-tokens); the contract is [contracts/voice](./contracts/voice/README.md)).

| Variable | Controls |
| --- | --- |
| `VOICE_PUBLIC_ORIGIN` | Voice's public origin, such as `https://voice.devresponse.com` (no path). The token endpoint mints a DevResponse Voice token for `resource=<VOICE_PUBLIC_ORIGIN>/v1`, and the session grant answers only for that resource. Unset: no Voice token can be minted (`invalid_target`). Checked at start-up: an http(s) origin with no path and no trailing slash (https in production). |
| `VOICE_OPERATOR_ORG_ID` | The kit ID (a UUID) of the operator's own organization, DevResponse's: the only organization where a role may carry the Voice operator keys `voice.ops.read` and `voice.ops.manage`. Set Voice's own `VOICE_OPERATOR_ORG_ID` to the same value. Unset: no role can be given either key. Never inferred from the platform or default organization. |

**Connecting Voice, step by step** (staging first; Voice's sign-in test needs all of it):

1. **`VOICE_OPERATOR_ORG_ID`**: the kit ID of the organization DevResponse's own staff belong to. On a stock install that is the default organization (`select id from app_organizations where is_default`, also shown in Administrator → Organizations), but confirm it is the one your staff are members of. Set the same UUID in Voice's `VOICE_OPERATOR_ORG_ID`. Then, as a super admin, give a role of that organization the operator keys and assign it to each operator by hand.
2. **`VOICE_PUBLIC_ORIGIN`**: the Voice API's public origin, exactly as Voice names its own resource (Voice's resource is that origin plus `/v1`). Voice's kit URL setting is this kit's origin, which is also the `iss` of every token.
3. **`COOKIE_DOMAIN`** on the kit: the parent domain the kit and the Voice UI share (for example `.devresponse.com` with the kit at `app.devresponse.com` and the Voice UI at `voice.devresponse.com`). The Voice UI is an Option C satellite, so it gets the same `COOKIE_DOMAIN`, `BETTER_AUTH_SECRET`, database and `DB_SCHEMA` as the kit ([Satellite Apps §5.2](./integration-satellite-apps.md#52-option-c-configuration)). Read the warning on `COOKIE_DOMAIN` above first: once it is set, every host under the domain receives the session cookie, and an A/B satellite there is no longer contained. Check sign-in on the kit itself after the change.
4. **Register the Voice UI as an enterprise application** (Administrator → Enterprise apps, as a super admin; `admin.apps.manage`), so the app switcher lists it: id `voice`, origin the Voice UI's origin, audience `<SSO_HANDOFF_AUDIENCE_PREFIX>:voice`, status available. Its host must be covered by `SSO_ALLOWED_ORIGIN_SUFFIXES` ([Satellite Apps §3.1](./integration-satellite-apps.md#31-primary-side-the-issuer)).
5. **Register the platform client** Voice reads organizations and people with. Signed in to the kit as a super admin, in a browser, with no impersonation, run in the browser console on the kit's own origin:

   ```js
   const me = await (await fetch("/api/v1/me")).json();
   const res = await fetch("/api/v1/admin/oauth-clients", {
     method: "POST",
     headers: { "content-type": "application/json" },
     body: JSON.stringify({
       name: "DevResponse Voice",
       scopes: ["platform.voice.lookup"],
       serviceAppUserId: me.appUserId,
     }),
   });
   console.log(res.status, await res.json());
   ```

   The answer shows `clientId` and `clientSecret` once; put them in Voice's settings for its kit client, never anywhere else. A second registration is refused (`409`) while one is active. To rotate, use `POST /api/v1/admin/oauth-clients/{id}/rotate-secret`; to replace it, revoke it first.

6. **Voice's connectors for Claude** (optional): let a person run Voice from Claude. Create the OAuth provider's tables (`pnpm db:auth:migrate`), then set, with your own Voice origin in both URLs:

   ```bash
   OAUTH_PROVIDER_ENABLED="1"
   OAUTH_PROVIDER_RESOURCES='[{"resource":"https://api.voice.example.com/mcp/voice","name":"DevResponse Voice","scopes":{"voice.read":"See your calls, messages, contacts and settings","voice.write":"Change your settings, contacts and bookings, and place calls"}},{"resource":"https://api.voice.example.com/mcp/operator","name":"DevResponse Voice operator","scopes":{"voice.read":"See every customer and the platform's health","voice.write":"Change customers and platform settings"}}]'
   ```

   Each URL is `VOICE_PUBLIC_ORIGIN` followed by exactly `/mcp/voice` or `/mcp/operator`. Leave the second service out if nobody runs the platform from Claude. The platform client of step 5 must exist: Voice exchanges the app's token with it. What a person can do is still their roles' `voice.*` permissions, read again at each exchange.

**Letting an application make organizations** (ADR-0005): register its client as in step 5 above, with `scopes: ["platform.organizations.provision"]` and the application's name. One such client can be active. Give `clientId` and `clientSecret` to the application's server, which exchanges them at `/api/v1/auth/token` and calls `PUT /api/v1/organizations/{id}`. Two platform scopes never go on one client.

**Letting Voice's billing say which plan an organization is on** (ADR-0006): register a third client the same way, with `scopes: ["platform.plans.write"]` and the name "DevResponse Voice billing". Put `clientId` and `clientSecret` in Voice's `KIT_PLANS_CLIENT_ID` and `KIT_PLANS_CLIENT_SECRET`. Without it Voice still enforces every plan itself, and nobody but super admins and the operator's organization holds a `voice.plan.*` permission here.

### AI agent gateway (MCP)

| Variable | Controls |
| --- | --- |
| `MCP_ENABLED` | Enable the `/api/mcp` Model Context Protocol endpoint (`1`/`true`). **Dark by default.** It authenticates with the same bearer credential as the machine API, so it also needs `API_KEYS_ENABLED` / `API_JWT_ENABLED`. See [design-mcp-agent-gateway.md](./design-mcp-agent-gateway.md). |
| `MCP_AUDIENCE_GRACE` | RFC 8707 rollout grace. **Off by default:** `/api/mcp` accepts only JWTs minted with `resource=<BETTER_AUTH_URL>/api/mcp` (an MCP audience). Set to `1`/`true` for a migration window so legacy tokens carrying the plain v1 audience (`API_JWT_AUDIENCE`) are also accepted; unset it once every agent requests the MCP resource. API keys are not audience-bound and are unaffected. |
| `MCP_DISPATCH_BASE_URL` | Origin the gateway self-calls when a tool invokes `/api/v1`. Default: `BETTER_AUTH_URL`. Point it at an origin that reaches the app **without** the edge proxy (e.g. `http://127.0.0.1:3000`) so the forwarded client IP below survives the hop. It must be an http(s) origin. In production it must be `https://` unless the host is loopback, because the agent's bearer rides on the hop, and a same-host hop can always use `127.0.0.1`. |
| `MCP_FORWARD_CLIENT_IP` | Whether that self-call carries the agent's resolved client IP as `x-forwarded-for`, or in the header `CLIENT_IP_SOURCE` names (so `/api/v1` audits and rate-limits the agent, not the gateway). **On by default.** It only holds where the hop bypasses the edge. An edge that appends to or overwrites the header the app reads the client IP from (`X-Forwarded-For` under `xff`, otherwise the one `CLIENT_IP_SOURCE` names) makes `/api/v1` read the gateway's own address instead, so set `0`/`false` there rather than pretending the agent IP survives. |
| `API_JWT_ISSUER` (with MCP) | While `MCP_ENABLED` is on this must be unset or identical to `BETTER_AUTH_URL`: `/.well-known/oauth-authorization-server` is served from `BETTER_AUTH_URL` and RFC 8414 requires the advertised `issuer` to be the URL its metadata was retrieved from. A divergent value **fails at boot**. |
| `MCP_REGISTRATION_ENABLED` | Enable `POST /api/mcp/register` — RFC 7591 agent self-registration (`1`/`true`). **Dark by default.** RFC 7592 registration *management* is deliberately not offered: the response carries no `registration_access_token` / `registration_client_uri`, and lifecycle (approve / scope / revoke / rotate) is admin-side. |
| `MCP_REGISTRATION_MODE` | `approval` (default — new agents park pending admin activation) or `open` (active but scopeless). |
| `MCP_REGISTRATION_DEFAULT_ORG` | Target org slug/id used when a registration request omits `organization`. Once set, a request naming a **different** org is refused (same generic error as an unknown org) unless that org is on `MCP_REGISTRATION_ALLOWED_ORGS`. This is an explicit operator choice, independent of the platform's default organization (`is_default`, which only routes human sign-ups). Prefer the org's **id**: a slug stops matching when the org is renamed, and registrations then fail closed with `Unknown organization` until the value is updated (the org Settings form warns about this on a slug edit, F-40). |
| `MCP_REGISTRATION_ALLOWED_ORGS` | Comma-separated org slugs/ids a registration may name in `organization`. Unset: only the default org is reachable (when one is set). With neither this nor a default configured, any active org resolves — the deliberate open multi-tenant mode. As with `MCP_REGISTRATION_DEFAULT_ORG`, an id survives a rename and a slug does not. |
| `MCP_REGISTRATION_MAX_PER_ORG` | Max **self-registered** active OAuth clients per org before registration is refused (`0` = unlimited; default `50`). Counted atomically with the insert under a per-org lock; admin-created clients and still-pending registrations never count. In `open` mode every registration is active at once and does count — the quota is then the hard ceiling on the public endpoint. |
| `MCP_REGISTRATION_PENDING_TTL_DAYS` | Days after which a still-`pending_approval` self-registration is expired by the reaper (`GET /api/internal/mcp-registration-reap` via Vercel Cron, or `pnpm mcp:reap` elsewhere): service user `deactivated`, membership `blocked`, client `revoked`, and an `mcp.client.expired` audit row per agent. Default `7`; `0` disables the sweep; blank = default. |

### Apps a person approves (OAuth provider)

Lets a person connect an outside app such as Claude or ChatGPT to a service of yours, and disconnect it under **Account → Connected apps**. The design is ADR-0004 in [architecture.md](./architecture.md#adr-0004--apps-a-person-approves-the-oauth-provider).

| Variable | Controls |
| --- | --- |
| `OAUTH_PROVIDER_ENABLED` | Enable it (`1`/`true`). **Dark by default:** off, the authorization server's endpoints and metadata answer 404 and the account shows no Connected apps. Its tables must exist first (`pnpm db:auth:migrate`). |
| `OAUTH_PROVIDER_RESOURCES` | The services an app may be approved for, as a JSON array of `{"resource", "name", "scopes"}`. **Required while enabled.** `resource` is the exact URL the app connects to and becomes the token's `aud`, compared character for character; it must be `https://` in production unless the host is loopback. `name` and the text of each scope are shown on the approval page as written, in every language. A list that does not parse fails at boot. |
| `OAUTH_PROVIDER_CLIENT_HOSTS` | Comma-separated host names whose apps may ask for approval. Default: `claude.ai,chatgpt.com`. Exact hosts only: no scheme, port, path or wildcard. |

Example:

```bash
OAUTH_PROVIDER_ENABLED="1"
OAUTH_PROVIDER_RESOURCES='[{"resource":"https://notes.example.com/mcp","name":"Example Notes","scopes":{"notes.read":"Read your notes","notes.write":"Write and change notes for you"}}]'
```

### Seeding

| Variable | Controls |
| --- | --- |
| `SEED_ADMIN_EMAIL`, `SEED_ADMIN_PASSWORD` | Local seed admin credentials. |
| `SEED_ADMIN_ADOPT_EXISTING` | Set `1` to let `db:seed` confer the admin grants on a **pre-existing** Better Auth account matching `SEED_ADMIN_EMAIL` that the seed did not create and cannot recognise as its own (not yet email-verified, or not already `superuser`). Off by default: such an account makes the seed **refuse** with exit code 1 and nothing written. Even when set, the account's password, `emailVerified` flag and status are left as found. See [Deployment §2](./deployment.md#2-one-time-database-bootstrap). |
| `DEV_SEED_PASSWORD` | Shared password for the multi-org dev fixture. |
| `DEV_SEED_ALLOW_PROD` | Set `1` to allow the dev fixture under `NODE_ENV=production` (otherwise it refuses). Does **not** lift the host guard below. |
| `DEV_SEED_ALLOW_REMOTE` | Set `1` to let `db:seed:dev` target a `DATABASE_URL` whose host is **not local** (`localhost` / `127.0.0.1` / `::1` / `0.0.0.0` / none). Off by default: a hosted URL makes the fixture refuse before opening a connection, regardless of `NODE_ENV`. Equivalent to `pnpm db:seed:dev --force`. See [Deployment §2](./deployment.md#2-one-time-database-bootstrap). |

### Observability (opt-in)

| Variable | Controls |
| --- | --- |
| `NEXT_PUBLIC_SENTRY_DSN` | **Presence enables** client monitoring and the build-time plugin. |
| `SENTRY_DSN` | Server DSN (defaults to the public DSN). |
| `NEXT_PUBLIC_SENTRY_ENVIRONMENT`, `SENTRY_ENVIRONMENT` | Environment tag (defaults to `NODE_ENV`). |
| `NEXT_PUBLIC_SENTRY_RELEASE` | Release tag (e.g. git SHA). |
| `NEXT_PUBLIC_SENTRY_TRACES_SAMPLE_RATE`, `SENTRY_TRACES_SAMPLE_RATE` | Tracing sample rates. |
| `NEXT_PUBLIC_SENTRY_REPLAYS_SESSION_SAMPLE_RATE`, `…_ERROR_SAMPLE_RATE` | Session-replay sampling. |
| `SENTRY_ORG`, `SENTRY_PROJECT`, `SENTRY_AUTH_TOKEN` | **Build/CI only** — source-map upload. Never expose `SENTRY_AUTH_TOKEN` to the client. |
| `METRICS_TOKEN` | **Presence enables** the Prometheus scrape endpoint `GET /api/metrics`. The route **fails closed** when unset (401, nothing exposed; an empty value counts as unset). Validated by the env schema: when set it must be **at least 32 chars** or the server refuses to boot. Scrapers present it as `Authorization: Bearer …`; compared in constant time. See [observability.md](./observability.md#5-metrics). |
| `LOG_LEVEL` | Structured-logger level: `fatal` \| `error` \| `warn` \| `info` \| `debug` \| `trace` \| `silent`. Defaults to `info` (and to `silent` under `NODE_ENV=test`). |

### Docs viewer & test escape hatch

| Variable | Controls |
| --- | --- |
| `DOCS_SOURCE`, `DOCS_ROOT`, `DOCS_INTERNAL_VISIBLE` | In-app docs viewer (all optional; defaults serve the repo `docs/` read-only). No setting makes the viewer execute document code: MDX renders as Markdown, and frontmatter is parsed as YAML only. |
| `HELP_ROOT` | Content root for the in-app help viewer (`/app/help`), the docs viewer's identical sibling. Optional; defaults to the repo `help/` folder. Shares `DOCS_SOURCE` / `DOCS_INTERNAL_VISIBLE`. The build bundles only the default `docs/` and `help/` folders with the viewers (F-88), so a `DOCS_ROOT` / `HELP_ROOT` elsewhere must exist on the server at run time (a mounted volume in Docker); on Vercel, keep the defaults. |
| `AUTH_RATE_LIMIT_DISABLED` | **Test only** — disables Better Auth's built-in sign-in rate limiter (whose counters live in the database-backed `rateLimit` table, shared across instances — review #199), and with it the per-account sign-in budget (10 attempts per address per 15 minutes, in `app_rate_limits`, F-55). Never set in production. |

### Operations & data retention

| Variable | Default | Controls |
| --- | --- | --- |
| `SHUTDOWN_TIMEOUT_MS` | 10000 | Graceful-shutdown budget (ms). On `SIGTERM`/`SIGINT` Next's own cleanup drains HTTP (in-flight requests finish, so their queries do too) and exits 143/130; the app's watchdog only ends the pg pool and exits with the same signal code if that drain overruns this budget, so a stuck request can never hang shutdown past it. Never ends the pool while HTTP is still draining (review #24). No-op on Vercel. Do not set `NEXT_MANUAL_SIG_HANDLE`. A positive integer: any other value (`10s`, `-1`, `0`) **fails boot**, and blank means unset (F-109). |
| `PROCESS_FATAL_ON_UNCAUGHT` | unset | Opt-in (`1`/`true`) fail-fast on `uncaughtException`. Next 16 treats `uncaughtException` **and** `unhandledRejection` as non-fatal, so by default the process-fault handlers only log + capture to Sentry. With the flag, an uncaught exception exits `1` after the capture so the orchestrator restarts the worker; an unhandled rejection never exits regardless (review #23). |
| `AUDIT_RETENTION_DAYS` | 365 | Retention window for `app_audit_events`, applied by the retention prune (the daily `outbox-drain` cron on Vercel, `pnpm db:prune` elsewhere). A compliance record, so the window is long. Set to `0` to disable that table's time-based prune. Values `1`–`29` are honoured as **30**: the database-side prune function (owned by the schema owner, review #83) clamps the window to a 30-day floor so the application credential cannot purge recent history; the worker logs the clamp. |
| `OUTBOX_RETENTION_DAYS` | 90 | Retention window for terminal `app_outbox` rows (`sent`/`failed`/`logged`), applied by the same retention prune. This window never deletes a `pending` row (an in-flight retry); an orphaned one is first failed by `OUTBOX_MAX_PENDING_DAYS` below, then reclaimed here like any other `failed` row. Set to `0` to disable. |
| `OUTBOX_MAX_PENDING_DAYS` | 7 | Age after which the same retention prune marks a still-`pending` outbox row `failed` and drops its unredacted delivery copy, so `OUTBOX_RETENTION_DAYS` can reclaim it. Such a row is an orphan: it was queued for a provider since removed or switched, which the drain never claims. The default is well past the retry budget. Set to `0` to disable. |

## 3. Config files

| File | Purpose |
| --- | --- |
| `next.config.mjs` | Static security headers (X-Frame-Options, HSTS, Reporting-Endpoints, …), `Cache-Control: private, no-store` on every `/api` route that does not set its own caching (I-07), next-intl plugin, opt-in Sentry plugin. The enforcing nonce-based CSP is minted per request in `src/proxy.ts`. |
| `vitest.config.ts` | Test config + coverage thresholds (the ratchet). |
| `playwright.config.ts` | E2E/accessibility browser test config. |
| `tsconfig.json` | TypeScript (strict; path aliases). |
| `eslint.config.mjs` | Linting (`eslint-config-next` + `typescript-eslint`). |
| `.prettierrc.json` / `.prettierignore` | Formatting (with Tailwind plugin). |
| `components.json` | shadcn/ui generator config. |
| `postcss.config.mjs` | Tailwind/PostCSS. |
| `docker-compose.yml` | Local PostgreSQL service. |
| `docker/postgres/init/*.sql` | Postgres extensions on first boot (`pgcrypto`, `pg_trgm`, `vector`), installed into `public`. |
| `.npmrc`, `.gitattributes`, `.gitignore` | Tooling/VCS settings. |

## 4. Local vs production

| Concern | Local | Production |
| --- | --- | --- |
| Database | Docker `pgvector/pgvector:pg17` on port 5444 | Managed PostgreSQL 17 with `pg_trgm`; direct endpoint (or pooled — see the pooler note above) |
| DB schema | `auth` (default `DB_SCHEMA`) | `auth`, or a per-app value via `DB_SCHEMA`; extensions in `public` |
| `NODE_ENV` | `development` | `production` |
| Secrets | Placeholder values in `.env` | Real, rotated secrets from a secrets manager |
| Email | Provider unset → outbox-only | Real provider (Resend/Mailgun) |
| Machine API | Usually off | Enabled per need with real signing key |
| Observability | Off (no DSN) | Sentry DSN set; source-map upload in CI |
| HTTPS/HSTS | HTTP (HSTS inert) | TLS terminated upstream; HSTS active |
| Client IP | App reached directly (fine for one developer) | Behind a proxy that overwrites the header `CLIENT_IP_SOURCE` names; never exposed directly ([Choosing the client-IP source](#choosing-the-client-ip-source)) |
| Migrations | `pnpm db:*` ad hoc | Run as a gated step **before** serving traffic |

## 5. Minimal `.env` template

```dotenv
# --- Required everywhere ---
NODE_ENV=development
NEXT_PUBLIC_APP_URL=http://localhost:3000
BETTER_AUTH_SECRET=<32+ random bytes>
BETTER_AUTH_URL=http://localhost:3000
DATABASE_URL=postgresql://devresponse:devresponse@localhost:5444/devresponse_db
DB_SCHEMA=auth

# --- Required if using SSO handoff ---
SSO_HANDOFF_ISSUER=http://localhost:3000
SSO_HANDOFF_AUDIENCE_PREFIX=devresponse-app
SSO_HANDOFF_APPLICATION_ID=portal
# Issuer only — an Ed25519 private JWK (see "Generating the handoff key" above)
SSO_HANDOFF_PRIVATE_KEY={"kty":"OKP","crv":"Ed25519","x":"…","d":"…"}

# --- Local seed admin ---
SEED_ADMIN_EMAIL=admin@devresponse.local
SEED_ADMIN_PASSWORD=ChangeMe-LocalOnly-123!

# --- Optional features (see .env.example for the full set) ---
# EMAIL_PROVIDER=resend
# API_KEYS_ENABLED=1
# API_JWT_ENABLED=1
# NEXT_PUBLIC_SENTRY_DSN=
```

> Use [`.env.example`](../.env.example) as the complete, commented reference — it documents every variable above plus the optional ones.

## 6. Secrets checklist

- [ ] `BETTER_AUTH_SECRET` — unique, ≥32 bytes, rotated on a schedule.
- [ ] `SSO_HANDOFF_PRIVATE_KEY` — Ed25519 JWK, **issuer only**, never on a satellite; **different** from `API_JWT_PRIVATE_KEY`.
- [ ] `API_JWT_PRIVATE_KEY` — Ed25519 JWK, only if JWT enabled.
- [ ] OAuth client secrets — per provider, only if social login enabled.
- [ ] `RESEND_API_KEY` / `MAILGUN_API_KEY` — only if email enabled, together with an `EMAIL_FROM` on a domain the provider has verified (production refuses the `@localhost` default once a provider is set).
- [ ] `SENTRY_AUTH_TOKEN` — build/CI only, never client-exposed.
- [ ] `METRICS_TOKEN` — only if scraping `/api/metrics`; long random secret (≥32 chars, enforced at boot), scraper-side only.
- [ ] `CRON_SECRET` — only if a scheduler calls `/api/internal/outbox-drain` or `/api/internal/mcp-registration-reap`; ≥32 chars, enforced at boot.
- [ ] `DATABASE_URL` — direct endpoint by default; a pooled endpoint also needs `DB_SEARCH_PATH_VIA_OPTIONS=0` + the three `ALTER ROLE` defaults (`search_path`, `statement_timeout`, `idle_in_transaction_session_timeout` — see the pooler note above).

---

## Variables read directly (not boot-validated)

Most variables above are validated at boot by `src/lib/env.ts` — a missing or malformed **required** one fails the process immediately. A few operational knobs are instead read straight from `process.env` at the point of use, so a bad value fails (or falls back) only when that feature runs, not at boot:

| Variable | Used by | If unset |
| --- | --- | --- |
| `CRON_SECRET` | `/api/internal/outbox-drain`, `/api/internal/mcp-registration-reap` | endpoints fail closed (401); when set, must be ≥32 chars (boot-time check) |
| `METRICS_TOKEN` | `/api/metrics` | endpoint fails closed (401); when set, must be ≥32 chars (boot-time check) |
| `LOG_LEVEL` | the Pino logger | defaults to `info` (`silent` under test) |
| `AUDIT_RETENTION_DAYS` / `OUTBOX_RETENTION_DAYS` / `OUTBOX_MAX_PENDING_DAYS` | `pnpm db:prune`, `/api/internal/outbox-drain` | default 365 / 90 / 7; `0` disables |
| `DB_MIGRATE_LOCALES` | `pnpm db:app:migrate` | localized email-template migrations applied unless `0`/`false`/`no`/`off` (the English base `locales/0000-email-templates-en.sql` is always applied) |
| `DB_MIGRATE_LOCK_TIMEOUT_MS` / `DB_MIGRATE_STATEMENT_TIMEOUT_MS` | `pnpm db:app:migrate`, `pnpm db:auth:migrate` | default 5000 / 600000 (5 s / 10 min); `0` disables one. A migration statement that waits longer for a lock fails and its file rolls back instead of queueing traffic behind it (F-94, [Deployment §5](./deployment.md#5-operations--gotchas)). A value that is not a whole number of milliseconds stops the migrator before it connects |
| `DB_MIGRATE_LOCK_WAIT_MS` | `pnpm db:app:migrate`, `pnpm db:auth:migrate` | unbounded: a runner waits for the migration advisory lock as long as another run holds it. A whole number of milliseconds from 1 to 3600000 bounds that wait, after which the runner exits 1 with `another session holds the migration lock`; `migrate-production.yml` sets 300000. Any other value, `0` included, stops the migrator before it connects (DEP2, [Deployment §5](./deployment.md#5-operations--gotchas)) |
| `DB_RUNTIME_LOGIN_PASSWORD` | `pnpm db:runtime-login` only | the command refuses to create or rotate a login (its retire modes need none). The password of the least-privilege login it creates or rotates: 32 to 128 characters of `A-Z a-z 0-9 _ -`, so it embeds in a connection URL unescaped. An input to that one command, run as the owner; `drk-deploy db:runtime-login` generates one and hands it over in memory (DEP4). **Never set it in Vercel** or the app's environment, where the login's password lives only inside the runtime `DATABASE_URL` (DEP3, [Deployment §8](./deployment.md#8-least-privilege-runtime-role-optional-recommended)) |
| `SENTRY_*` / `NEXT_PUBLIC_SENTRY_*` | Sentry build + runtime | Sentry stays off unless a DSN is present (see [Observability](./observability.md)) |
| `DEPLOY_GATE_WAIT_MS` | the production build's schema gate (`scripts/deploy-gate.ts`, `pnpm run vercel-build`) | default 600000 (10 min); at most 1800000; `0` is a single check. How long a production build polls for its migrations before it fails ([Deployment §1.1](./deployment.md#11-the-live-path-vercel-git-integration-automated-migrations-schema-gate)). Build-only: the app never reads it. Any other value fails the build |
| `DEPLOY_GATE_PREBUILT_AFTER_MIGRATE` | the schema gate, for a local `vercel build --prod` | **Never set it in Vercel.** `drk-deploy deploy`/`up` set it to the commit they have just migrated, for their own build, which then skips the check. It is refused on Vercel's build machines whatever its value, and honoured elsewhere only when it equals the commit being built |

The gate also reads three variables Vercel sets for every build when **Automatically expose System Environment Variables** is on: `VERCEL_ENV` (only `production` is checked; a Vercel build without it is refused), `VERCEL_BUILD_IMAGE` (present only on Vercel's build machines) and `VERCEL_GIT_COMMIT_SHA` (the commit being built; a local build uses `git rev-parse HEAD`). And it connects with the build's own `DATABASE_URL`, `DB_SCHEMA` and `DB_SEARCH_PATH_VIA_OPTIONS`, the runtime values above.

---

_Next: [Deployment](./deployment.md) for build, release, and from-scratch stand-up._
