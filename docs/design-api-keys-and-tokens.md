---
title: "Design: API Keys & Access Tokens"
description: Canonical design for the machine-credential subsystem — API keys, OAuth2 client-credentials, and EdDSA JWT access tokens behind the versioned /api/v1 surface.
group: Reference
order: 81
visibility: internal
---

# Design: API Keys & Access Tokens

_Audience: maintainers of the machine-credential subsystem. This is the canonical design doc for the credentials that authenticate the versioned `/api/v1` surface — API keys, OAuth2 client-credentials clients, and EdDSA JWT access tokens. The source under `src/lib/api-auth/**` is authoritative; section numbers here match the `design-api-keys-and-tokens.md §N` citations in those files._

Companion docs: the human-readable endpoint list and integrator walkthrough is [API Reference & Clients](./api.md), the env vars are in [Configuration](./configuration.md#machine-api-credentials-both-paths-dark-by-default), and the secret-handling policy is in [SECURITY.md](../SECURITY.md#handling-of-secrets).

---

## 1. Overview & threat model

The subsystem lets a non-browser caller authenticate to `/api/v1/**` with an `Authorization: Bearer …` header instead of a session cookie. There are three credential kinds, all converging on one resolver and one authorization rule:

| Kind | Looks like | Stored as | Verified by |
| --- | --- | --- | --- |
| API key | `drk_live_…` / `drk_test_…` | SHA-256 hash (`app_api_keys.key_hash`, unique) | Hash lookup (O(1)) |
| OAuth2 client | `client_id` `drkc_…` + secret `drkcsec_…` | SHA-256 hash of the secret | Constant-time hash compare |
| JWT access token | `eyJ…` (EdDSA) | Nothing — stateless | JWKS signature + `iss`/`aud`/`exp` |

Design principles enforced in code:

1. **No plaintext at rest.** API-key and client secrets are surfaced exactly once at creation/rotation; only a SHA-256 hash is persisted (`src/lib/api-auth/api-key.ts`, `oauth-clients.server.ts`). JWTs hold no server-side secret at all.
2. **Least privilege by construction.** A credential's authority is the **intersection** of its granted scopes and its owner's live permissions, and it can never be minted to out-scope its creator (§7).
3. **Independent keys.** The JWT signing key and audience are deliberately separate from `SSO_HANDOFF_PRIVATE_KEY` (the Ed25519 key behind the 60-second subdomain handoff, published at `/api/sso/jwks.json`) — different key, different audience, different purpose; the env schema refuses one JWK serving both.
4. **Dark by default.** Both `API_KEYS_ENABLED` and `API_JWT_ENABLED` default OFF (§10); the tables exist regardless so enabling is a config flip, not a migration.

Threats explicitly handled: secret theft at rest (hash-only storage), timing side-channels on secret comparison (constant-time compare, P2-3), bearer self-escalation (caller-aware grantability, §7), a banned owner retaining machine access (`isBetterAuthUserBanned` chokepoint, AUTH-1), cross-tenant drift (credentials resolve against their bound org, not the active-org cookie, MACHINE-1), and credential stuffing against the token endpoint (per-credential + global rate-limit floor, P2-4).

---

## 2. OAuth2 client-credentials principals

_Source: `src/lib/api-auth/oauth-clients.server.ts`._

A **client** is a named, non-human principal — the OAuth2 `client_credentials` actor. It does not have permissions of its own: it borrows a dedicated **service user's** authority (`app_oauth_clients.app_user_id` references an `app_users` row), so the same status/membership gates that apply to any user apply to the client. Its granted `scopes` are intersected with that service user's permissions exactly like any other credential (§7).

- **Identifiers.** `client_id` is `drkc_<24 base62>`; the secret is `drkcsec_<40 base62>`. The secret is shown once and stored only as a SHA-256 hash (`hashSecret`), exactly like an API key (§5).
- **Creation.** `createOauthClient` generates the id + secret, hashes the secret, and inserts the row bound to the chosen service user and org. Returns `clientSecret` once.
- **Verification.** `verifyClientCredentials(clientId, clientSecret)` looks the row up by the unique `client_id`, rejects non-`active` rows, and compares the presented secret's hash against the stored hash with **`timingSafeHexEqual`** (constant-time over the 64-char hex digests, P2-3) — a plain `!==` would short-circuit and leak digest bytes through response timing.
- **Lifecycle.** `updateOauthClient` (name/scopes), `revokeOauthClient` (status → `revoked`, idempotent on `active`), and `rotateOauthClientSecret` (re-hash a fresh secret in place, returning the new plaintext) are governed by the admin `admin.clients.*` permissions via `/api/v1/admin/oauth-clients`. Each write carries its own `status = 'active'` guard, so it acts on the row as it is when the write runs, not as the route read it (F-72): a secret rotation that races a revoke writes nothing and answers `409`, where it used to put a fresh secret on the revoked row and answer `200`. An API-key rotation retires the old key the same way before it inserts the successor, so two rotations of one key mint one successor and a rotation racing a revoke mints none. A revoke that finds the credential already revoked returns false, and the console's `DELETE` routes then answer `alreadyRevoked` without an audit row.

Clients exchange their credentials for a JWT at the token endpoint (§6.1); they are not themselves presented on resource requests.

---

## 3. Caller resolution

_Source: `src/lib/api-auth/resolve-caller.server.ts`._

`resolveCaller(request)` is the single entry point that understands every credential kind and returns a normalized `ResolvedCaller` (or `null`). It only answers _"who is this?"_ — status/membership and permission∩scope decisions belong to the guard (§8). Resolution order, first match wins:

1. `Authorization: Bearer drk_…` → **API key** (detected by `looksLikeApiKey`, the `drk_` product prefix). Gated on `API_KEYS_ENABLED`; verified by hash lookup; usage stamped best-effort.
2. `Authorization: Bearer eyJ…` → **JWT** (anything bearer that is not an API key). Gated on `API_JWT_ENABLED`; verified via JWKS against the resource's expected audience (§6.1), then the source-credential check (`cid`, §6.5). `resolveCallerDetailed` also reports *why* a bearer failed so the v1 guard can answer `401 credential_revoked` / `401 invalid_token` (audience) instead of a generic 401. Any other refused bearer is the generic `401 unauthorized`, but its `WWW-Authenticate` challenge still carries RFC 6750's `error="invalid_token"`, so a strict client knows to fetch a new token (I-04); only a request with no credential gets the bare realm.
3. No bearer → **session cookie** via the existing `getCurrentSession()`.

The resolved shape:

```ts
interface ResolvedCaller {
  kind: "session" | "api_key" | "jwt";
  betterAuthUserId: string;
  access: UserAccessContext; // same shape cookies produce — basis for every authz check
  grantedScopes: string[] | null; // null for cookies (full authority); array for bearer, a JWT's capped at its source credential's current scopes (§6.5)
  isBearer: boolean; // bearer → CSRF/origin guard is N/A
  credentialId: string | null; // api_key id / jwt jti, for audit (the v1 rate limit keys a JWT on its `cid`, §10.2)
  source?: CallerSource | null; // the session / key / token source to re-check at issuance (F-10, §5.3)
}
```

Two invariants are enforced here at the chokepoint, for **both** bearer paths:

- **AUTH-1 (banned owner).** A Better Auth ban revokes browser sessions but does not touch `app_users.status` — which is all `getUserAccessContext` reads — so a key/token would otherwise keep authenticating. `isBetterAuthUserBanned` (`src/lib/api-auth/ban-status.server.ts`) is consulted before returning, and an `unban` automatically restores machine access with no extra bookkeeping.
- **MACHINE-1 (bound tenant).** The access context is resolved against the org the credential is bound to (the key's `organization_id` / the token's `org` claim), never the `active_org` cookie, so a credential always acts in its minted tenant.
- **MACHINE-2 (bound reach).** MACHINE-1 pins *which* membership the credential resolves against; MACHINE-2 pins how far it can then see. `getUserAccessContext` expands a **global superuser** principal to the full superuser permission set on the bound path too (correctly — a bound superuser really does hold every capability inside its bound tenant), and the org-boundary helpers used to read that marker as "every org". A key minted in org A whose owner happened to be a superuser therefore administered the whole platform, and an org admin holding `admin.apikeys.manage` could mint exactly such a key on behalf of any superuser co-member. `resolveOrgScope` / `canAccessOrg` / `canAccessUser` now gate the bypass on `hasCrossOrgReach` (`src/lib/admin/access-scope.server.ts`): an **org-bound context is confined to its bound org**, and to nothing when it has none. `isSuperadmin` is unchanged and still reports the principal's true rank. Cookie sessions are untouched. Two consequences follow from the cap, and both are enforced rather than assumed:
  - **Layer 2 — on-behalf issuance.** All four paths that hand the ACTOR a one-time secret for a credential that authenticates as SOMEONE ELSE return **403** when that principal is a superuser and the acting caller is not: `POST /api/administrator/api-keys`, its `[id]/rotate` twin, `POST /api/v1/admin/oauth-clients` and ITS `[id]/rotate-secret` twin (`ownerOutranksActor`). "Is a superuser" is the principal's RANK (`userHoldsSuperuserGrant`), not its current authority: since F-09 a grant held in a suspended organization confers no authority, but it wakes when that organization is reactivated, so a credential minted or rotated in the meantime would then authenticate as a platform superuser. The two rotate paths were the softer targets — they carried the existing scopes forward verbatim and never ran the scope bound at all, which F-01 closed by routing them through the shared issuance rule (§7). Per **P1-1**, the "acting caller is a superadmin" exemption requires a COOKIE session (`grantedScopes === null`): `access.permissions` is the credential OWNER's held set, not the credential's authority, so a superuser-owned but narrowly-scoped key is *not* exempt.
  - **Impersonation is refused to a bound credential.** `POST /api/administrator/users/[id]/impersonate` returns **403** for any org-bound caller, and `targetOutranksActor` refuses an org-bound actor any global-superuser target. Both are RANK rules rather than permission-subset comparisons, because the subset comparison is vacuous for a bound superuser credential — its expanded set is the whole `ADMIN_PERMISSION_CATALOG`, a superset of every target's. Impersonation returns a *cookie* session, which is unbound by definition, so it is the one action that could convert a tenant-confined credential into an unconfined one.

An **org-less** credential (minted with `organization_id = null`, which only an unbound superadmin can create) is org-bound to the principal's earliest membership and scoped there — the same rule its non-superuser counterpart has always followed. There is no credential shape that reaches every tenant.

---

## 4. Database schema

_Source: `src/db/migrations/0001-initial-schema.sql`, `src/db/migrations/0002-release.sql` (the later columns and constraints) and `src/db/schema/app-schema.ts`._

Three tables back the subsystem. They are created by the baseline migration and exist whether or not the feature flags are on.

| Table | Purpose | Key columns |
| --- | --- | --- |
| `app_api_keys` | Machine API keys | `key_hash` (unique), `key_prefix`, `scopes text[]`, `status`, `expires_at`, `app_user_id`, `organization_id`, `last_used_at`/`last_used_ip`, revocation columns |
| `app_oauth_clients` | Client-credentials principals | `client_id` (unique), `client_secret_hash`, `app_user_id` (service user), `scopes text[]`, `status`, `secret_rotated_at` (migration `0004`, a section of `0002-release.sql`; retires tokens issued before a secret rotation, §6.5) |
| `app_revoked_tokens` | Vestigial JWT `jti` denylist (no writer — outstanding-token revocation is the `cid` check, §6.5; kept from the frozen `0001` migration until a later core migration drops it) | `jti` (PK), `expires_at`, `revoked_at`, `reason` |

Notes:

- Both `app_api_keys.app_user_id` and `app_oauth_clients.app_user_id` are `on delete cascade` references to `app_users` — deleting the owner transitively disables the credential.
- Only the **hash** is stored; there is no column that could hold a plaintext secret.
- `app_revoked_tokens` stays bounded (empty in practice): the `pnpm db:prune` retention job still purges rows once `expires_at` passes (§6.5).
- `scopes` is a Postgres `text[]`; the codec/matcher in `scopes.ts` operates on string arrays (§7).

---

## 5. API keys

_Source: `src/lib/api-auth/api-key.ts` (pure codec) and `src/lib/api-auth/api-keys.server.ts` (persistence)._

### 5.1 Format

```
drk_<env>_<random>
```

- `drk` — fixed **product prefix** (`API_KEY_PRODUCT_PREFIX`). It lets the resolver distinguish a key from a JWT by inspecting the bearer token's leading bytes (`looksLikeApiKey`).
- `<env>` — `live` | `test`, stamped from `API_KEY_ENV_TAG` (the `ApiKeyEnvTag`). Purely a human/operational label.
- `<random>` — 32 base62 chars, ~190 bits of CSPRNG entropy via `globalThis.crypto.getRandomValues` (Web Crypto, so the codec runs in both the Node and edge runtimes).

The non-secret **display prefix** is `drk_<env>_<first 8 random chars>` (e.g. `drk_live_AbCd1234`), stored in `key_prefix` and safe to show in UIs.

### 5.2 Hashing at rest

Only the **SHA-256** hex digest of the plaintext is persisted, in `app_api_keys.key_hash` (unique-indexed). Verification recomputes the hash and looks it up by that index — an O(1) read with no plaintext ever at rest. A fast hash with a unique index (not bcrypt/argon2) is the correct choice here: those KDFs exist to slow brute-forcing of low-entropy human passwords, which does not apply to a 190-bit secret. `hashSecret` is the same digest, reused for OAuth client secrets (§2).

### 5.3 Lifecycle

- **Create** — `createApiKey` generates, hashes, persists, and returns `plaintext` exactly once. The owner is `app_user_id`; the key is bound to `organization_id`; `created_by` records the actor. Every route passes the caller's own credential as `issuedVia`, which puts the insert behind the issuance fence (F-10, below).
- **TTL** — `expires_at` is optional; `API_KEY_DEFAULT_TTL_DAYS` supplies a UI default (unset = no default expiry, and the UI warns). `verifyApiKey` rejects an expired key.
- **Revoke** — `revokeApiKey` sets `status = 'revoked'` (+ `revoked_by`/`revoked_reason`); idempotent (guarded on `status = 'active'`), returns `false` for an unknown id.
- **Rotate** — `rotateApiKey` issues a fresh key with the same owner/scopes/expiry and revokes the old one **in a single transaction** (`revoked_reason = 'rotated'`), so rotation is atomic. Inside it the old key is retired first, and only while it is still `active`: a key revoked after the route's check (a manual revoke, another rotation, a password eviction) is never rotated into a live successor, and its revoker and reason are kept. The transaction takes the fence's owner lock first.
- **Revoke on a new password (F-10)** — a completed password reset (`onPasswordReset`) and an admin set-password (`setBetterAuthUserPassword`) first end every session of the account, then call `revokeBearerCredentialsOf` (`src/lib/api-auth/credential-eviction.server.ts`). It revokes every active key whose `app_user_id` is the account and every active OAuth client acting as it, with `revoked_reason = 'password_reset' | 'password_set'` and one `api_key.revoked` / `oauth_client.revoked` audit row each. A key minted with a stolen cookie therefore does not outlive the reset. Keys the account minted for *other* principals (`created_by`) are left alone, and so are MCP agents, which have no password. A self-service password change revokes nothing.
- **Revoke on a soft-delete (I-19)** — an admin soft-delete (`DELETE /api/administrator/users/[id]`, the `soft_delete` bulk action) calls the same `revokeBearerCredentialsOf` with `revoked_reason = 'owner_deleted'`, after its ban has ended the sessions and its cascade has committed. Before, the keys stayed `active` and worked again once the user was restored and approved. Restore brings none of them back ([admin-manager §8.1](./admin-manager.md#soft-delete-and-restore-f-57-i-19)). A ban, a block or a suspension still only stops them while it lasts (AUTH-1).
- **The issuance fence (F-10)** — revoking from a one-time snapshot left a gap: a request that authenticated a moment earlier, with the account's cookie or with one of its keys, could insert a key after the snapshot, and keys can mint keys. So the eviction and every issuance take a row lock on the owner's `app_users` row (`src/lib/api-auth/issuance-fence.server.ts`). The eviction takes `FOR NO KEY UPDATE`, then revokes keys and clients with one set-based `UPDATE … RETURNING` each, in one transaction. `createApiKey` / `createOauthClient` with `issuedVia` take `FOR SHARE`, re-check that the caller's session row, key, or token source is still live, and only then insert. The two locks conflict, so an issuance either commits first and is revoked by the eviction that waited for it, or waits and is refused (`IssuingCredentialRevokedError`, answered as `401 credential_revoked` on `/api/v1`, `401 unauthenticated` on the first-party route, and audited as `*.create_denied` / `issuing_credential_revoked`). The transactions are pinned to READ COMMITTED so the re-check sees what committed during the lock wait. The eviction repeats its pass until one revokes nothing (at most five, then it throws), which catches an unfenced insert that committed mid-pass.
- **Verify** — `verifyApiKey(plaintext)` returns the resolved key + owner identity, or `null` when unknown / non-`active` / expired. The owner's account status is checked downstream by the resolver via `getUserAccessContext`; the banned-owner check is the resolver's job (§3).
- **Usage stamp** — `touchApiKeyUsage` writes `last_used_at`/`last_used_ip` fire-and-forget; it is never awaited on the hot path and never throws into it (telemetry must not break auth).

### 5.4 The `account.apikeys.manage` scope

A signed-in user manages **their own** keys through `/api/v1/me/api-keys*` without holding any `admin.*` permission. That self-service surface is gated by the `account.apikeys.manage` account scope (§7); `account.read` covers listing. Governance of _any_ user's keys is the separate admin surface (`/api/v1/admin/api-keys`, `admin.apikeys.*`).

**Tenant confinement (F-01).** The surface is account-wide — every key the user holds, in every org — only for the owner on an ordinary cookie session. A **bearer** caller is confined to the one org its credential acts in, exactly like an impersonated session (IMP-1): listing is filtered to that org, and revoking or rotating a key in any other org answers `404`, the same as a key that is not the caller's (`tenantConfinement` / `isWithinTenant`, `src/lib/account/guard.server.ts`). A bearer rotation must also pass the issuance rule (§7) against the key's scopes, so a key scoped only `account.apikeys.manage` cannot rotate its owner's `admin.*` key and receive it. Without both, a credential bound to org A could list its owner's org-B keys and rotate one into a fresh org-B admin secret.

---

## 6. JWT access tokens & JWKS

_Source: `src/lib/api-auth/jwt.server.ts`, `src/app/api/v1/auth/token/route.ts`, `src/app/api/v1/jwks.json/route.ts`._

JWTs let high-throughput clients verify by signature instead of a per-request DB lookup. They are **EdDSA / Ed25519** (asymmetric), so resource servers verify with the public JWKS while only the issuer holds the private key.

> **Documented design deviation.** The original design proposed Better Auth's `jwt()` plugin; we sign with `jose` directly instead — it is already a dependency (no new package, no plugin-version API risk), keeps the signing key in our own env/KMS reference rather than a Better-Auth-managed table, and is trivially unit-testable offline. The public contract (asymmetric EdDSA + a `/api/v1/jwks.json` document + `kid` rotation) is identical.

### 6.1 Token endpoint — `POST /api/v1/auth/token`

OAuth2-style. Exchanges a long-lived credential for a short-lived JWT. The endpoint is itself unauthenticated (the credential _is_ the auth), rate-limited per client/IP plus a global floor (the pre-auth buckets are shared across instances via Postgres — §10.2), and sets `Cache-Control: no-store`.

Grants:

- `client_credentials` — `client_id` + `client_secret` (§2).
- `api_key` — an `api_key` (a `drk_…` key), gated on `API_KEYS_ENABLED`.

Flow: resolve the credential → re-check that the principal is an **active member of the credential's bound org** (MACHINE-1) → reject + audit a **banned** principal (MAPI-2; `decideSecureAccess` never reads the Better Auth `banned` flag, so this is an explicit mint-time gate) → apply optional **down-scoping** → resolve the **`resource`** → cap the **TTL** → mint. An optional `scope` parameter narrows the token to a subset of the credential's scopes; a requested scope that exceeds the credential is rejected with `invalid_scope` (never a superset). Success emits a `token.issued` audit event (with the resource, audience and effective `expires_in`); failures use `invalid_client` / `unsupported_grant_type` / `invalid_scope` / `invalid_target`.

- **`resource` (RFC 8707, review #50/#53).** `src/lib/api-auth/resources.ts` derives the allow-list from the deployment's own origin: `<BETTER_AUTH_URL>/api/v1` (the default when the parameter is omitted → `aud = API_JWT_AUDIENCE`, so pre-existing clients and verifiers are unaffected) and `<BETTER_AUTH_URL>/api/mcp` (→ `aud` = that identifier). Matching is exact after URL normalisation and trailing-slash trimming — no sub-paths, query strings or fragments; anything else is `400 invalid_target`. The check runs only after the credential verified, so it is not an oracle for unauthenticated callers.
- **TTL cap (review #48).** For the `api_key` grant the lifetime is `min(API_JWT_ACCESS_TTL_SECONDS, floor((expires_at − now) / 1000))`, so a token never outlives the key it came from; a key with under one second left is refused with `invalid_client` rather than minting a 0-second token (a key already past `expires_at` never gets past `verifyApiKey`). The response's `expires_in` reports the capped value.

### 6.2 Minting & claims

`mintAccessToken` signs with the private key from `API_JWT_PRIVATE_KEY`:

| Claim | Value |
| --- | --- |
| `alg` (header) | `EdDSA` |
| `kid` (header) | `API_JWT_KID`, else the JWK thumbprint |
| `iss` | `API_JWT_ISSUER`, defaulting to `BETTER_AUTH_URL` |
| `aud` | per `resource` (§6.1): `API_JWT_AUDIENCE` (default `devresponse-api`) for the v1 API, or `<origin>/api/mcp` for the MCP gateway |
| `sub` | the principal's Better Auth user id |
| `scope` | space-delimited effective scopes |
| `org` | the bound organization id |
| `jti` | a UUID — used for audit, and as the rate-limit key only for a legacy token with no `cid` (§10.2) |
| `cid` | `"<api_key\|oauth_client>:<row id>"` — the credential the token was minted from, re-checked on every request (§6.5) and the key of its per-credential rate limit (§10.2) |
| `iat` | issue time; compared with an OAuth client's `secret_rotated_at` (§6.5) |
| `exp` | now + `API_JWT_ACCESS_TTL_SECONDS` (default 900, hard-capped ≤ 3600), never past the source API key's `expires_at` (§6.1) |

The signing key is an Ed25519 JWK JSON string (containing the private `d` member). `getKeyMaterial` parses it, imports the signing key, derives the public JWK (stripping `d`, stamping `alg`/`use`/`kid`), and caches the result.

### 6.3 JWKS publication — `GET /api/v1/jwks.json`

Publishes the public JSON Web Key Set used to verify issued tokens. Public, unauthenticated, and cacheable (`Cache-Control: public, max-age=300`) — verifiers hold no signing secret. When issuance is disabled (or no key is configured) it returns a well-formed **empty** key set (`{ "keys": [] }`, 200) rather than an error.

> The canonical `/.well-known/jwks.json` location can be added later via a rewrite; Next.js route folders cannot begin with a dot.

### 6.4 Key rotation & verify-only window

_Source: `getPublicJwks` / `verifyAccessToken` (P3-7) and `src/lib/env.ts`._

The published/verified key set is the **current** signing key plus an **optional previous** key:

- `API_JWT_PRIVATE_KEY` / `API_JWT_KID` — the current key. The only key used to **mint**.
- `API_JWT_PREVIOUS_PRIVATE_KEY` / `API_JWT_PREVIOUS_KID` — the prior key during a rotation overlap. Its **public half only** is published and accepted; it is **never** imported as a signing key.

`verifyAccessToken` builds a local JWK Set (current + previous) and `jose` selects the key by the token's `kid`, so a token minted with either key verifies during the overlap. To rotate with **zero downtime**: move the old `API_JWT_PRIVATE_KEY` to `API_JWT_PREVIOUS_PRIVATE_KEY`, set the new key as `API_JWT_PRIVATE_KEY`, then remove the previous entry once the window drains (≤ `API_JWT_ACCESS_TTL_SECONDS`, since every pre-rotation token has expired by then). When the deployment relies on the JWK thumbprint for `kid` (no pinned `API_JWT_KID`), the previous key's `kid` matches automatically and `API_JWT_PREVIOUS_KID` is unnecessary.

### 6.5 Revocation of outstanding tokens (`cid`)

_Source: `src/lib/api-auth/revocation.server.ts` (review #43)._

Access tokens are stateless, so killing one before its natural `exp` needs a per-request read against something that revocation actually writes. Every token carries a **`cid` claim** naming the credential it was minted from, and the resolver's JWT branch calls `readActiveSourceCredential(credential, iat)` on every request — **one primary-key read**:

- **API key** — the row must be `active` and not past `expires_at`. `revokeApiKey` and `rotateApiKey` both flip the old row to `revoked`, so a revoke **or** a rotation retires every token minted from that key on its next request (`401 credential_revoked`). The same holds for the keys and clients a password reset or admin set-password revokes (F-10, §5.3).
- **OAuth client** — the row must be `active`, and the token's `iat` must not precede `secret_rotated_at` (migration `0004`, stamped by `rotateOauthClientSecret`). Revoking the client kills all its tokens; rotating its secret kills those minted with the old secret while the client itself keeps minting.
- **Scope edits** — the same read returns the row's current `scopes`, and the resolver caps the token's `scope` claim at them (`intersectScopes`, F-71). Narrowing a client, through `PATCH /api/v1/admin/oauth-clients/{id}` or the Agents console's `PATCH /api/administrator/mcp-agents/{id}`, therefore strips the removed scopes from its outstanding tokens on their next request: a route that needs one answers `403`, and the scopes the client kept go on working. Before this the tokens held the removed scopes until `exp`. A token can only narrow: widening a client does not widen the tokens minted before it. The MCP gateway resolves its tokens through the same resolver, so its self-call exchange copies the capped set.

A token minted before the `cid` claim existed (a legacy token) has no `cid` and is honoured until its `exp` — a window of at most `API_JWT_ACCESS_TTL_SECONDS` after the deploy that closes on its own. No positive cache sits in front of the read: it would reintroduce a revocation lag equal to its TTL, which is exactly the gap this check closes, and the read replaced the (always-empty) `jti` denylist lookup, so per-request DB cost is unchanged.

> **What happened to the `jti` denylist.** The original design recorded revoked `jti`s in `app_revoked_tokens`, but nothing ever wrote to it — every operational revocation is a credential-level act, and a per-token kill switch had no caller or UI. `revokeJti` / `isJtiRevoked` were removed rather than wired. The table stays (it is in the frozen `0001` migration and costs nothing empty), `pruneExpiredRevocations` keeps the `pnpm db:prune` retention contract, and a later core migration may drop it. Banning the owner (AUTH-1, §3) remains the principal-wide kill switch.

---

## 7. Scope model & the intersection rule

_Source: `src/lib/api-auth/scopes.ts`._

**Scopes ARE the existing permission vocabulary.** The catalog a credential may be granted (`API_SCOPE_CATALOG`) is every `admin.*` permission key (`ANY_ADMIN_PERMISSION` from `src/lib/admin/permissions.ts`) plus a small set of user-level `account.*` scopes. Expressing a credential's authority in the same terms `requireAdminPermission` already enforces means a credential can never invent authority the permission model doesn't understand. The module is intentionally pure (no IO, no `server-only`) so route handlers, the resolver, seed/tooling, and tests share one matcher.

`ACCOUNT_SCOPES` (self-service, **not** `app_permissions` rows; gate the strictly self-scoped `/api/account/*` + `/api/v1/me/*` routes that need only an active membership):

- `account.read` — `GET /api/v1/me`, `GET /api/v1/me/api-keys` (and the guard call of `GET /api/account/export`, which then refuses every bearer credential: the data-subject export is cookie-only, F-151)
- `account.profile.write` — `PATCH /api/account/profile`
- `account.preferences.write` — `PUT /api/account/preferences`
- `account.apikeys.manage` — `POST /api/v1/me/api-keys`, `DELETE`/`rotate` on `/api/v1/me/api-keys/[id]`

Every self-service handler passes its scope literal to `requireAccountUser(request, scope)`; a bearer credential lacking it is refused with `403 insufficient_scope` before any write, while a cookie session (`grantedScopes === null`) passes unconditionally. A source scan in `tests/unit/admin-route-scope-invariant.test.ts` fails CI if a `/api/account/*` or `/api/v1/me/*` handler calls the guard without a scope.

### Matching

- **Exact** — a granted scope equal to the required permission matches.
- **Wildcard** — a granted scope ending in `.*` matches any required key sharing the prefix (e.g. `admin.users.*` ⊇ `admin.users.read`). The stored grant may use a wildcard; the matcher expands it at check time so authorization stays explicit and auditable.
- **`*`** — full-authority sugar (rarely issued).
- `scopesAuthorize(grantedScopes, required)` — `null` grant means "no scope restriction" (cookie sessions carry the principal's full authority); bearer credentials always pass an explicit (possibly empty) array.

### The intersection rule (least privilege by construction)

A credential's effective authority is **`scopes ∩ owner's live permissions`**. This is enforced at two moments:

1. **At use** — the guard requires `caller.access.permissions.includes(perm) && scopesAuthorize(caller.grantedScopes, perm)` (§8). Even a key carrying `admin.users.delete` does nothing once its owner loses that permission.
2. **At creation** — a credential can never be minted to out-scope its creator:
   - `ungrantableScopes(creatorPermissions, requested)` — `account.*` is always self-grantable (it only ever acts on the creator's own account); every other scope must be a permission the creator currently holds; unknown scopes are rejected. A wildcard is grantable only if the creator holds **every** catalog key under the prefix.
   - `ungrantableScopesForCaller(callerPermissions, callerGrantedScopes, requested)` closes the **bearer self-escalation** gap: a cookie caller (`callerGrantedScopes === null`) delegates with full user authority, but a **bearer** caller may delegate only scopes it already holds — so a narrowly-scoped key can never mint a broader one. On behalf of **another** principal, the issuance rule (item 3) additionally requires the issuer's **live permissions** to cover every scope (`scopes ∩ permissions`, F-05): a bearer grant can name more than its owner holds (an agent ceiling set above its service user's role, or a key whose owner was later downgraded) — inert at use, where the guards intersect with live permissions, but live if conferred on a credential for a co-member who does hold it. Re-issuing the issuer's **own** credential (a key rotating itself) is not bounded this way, since the excess stays inert.
3. **At every issuance, through one chokepoint (F-01).** `unissuableScopes` (`src/lib/api-auth/issuance.ts`) is the single rule every path that hands out a credential, or changes what one can do, runs before it writes. "Issuance" includes **rotation** (the successor carries the original scopes forward and the new secret goes to whoever asked) and **re-scoping an OAuth client** (the caller may already hold its secret). The rule is `ungrantableScopesForCaller` plus: **no account-WRITING scope (`account.apikeys.manage`, `account.profile.write`, `account.preferences.write`, or a wildcard over them) on a credential that authenticates as someone other than the issuer** — and an impersonated session never counts as the owner, since it only carries the borrowed identity. Those scopes act on the owner's own account, so an administrator must never hold them for another principal: an on-behalf key carrying `account.apikeys.manage` reached the owner's self-service key surface, and from there their keys in other tenants. `account.read` stays grantable on behalf — read-only introspection inside the credential's tenant, which a service principal's `/me` probe and an agent's `whoami` tool need. The paths: `POST /api/administrator/api-keys` and its `[id]/rotate`; `POST /api/v1/admin/oauth-clients`, its `PATCH [id]` and `[id]/rotate-secret`; `PATCH /api/administrator/mcp-agents/[id]`; `POST /api/v1/me/api-keys` and, for a bearer caller, its `[id]/rotate`. `tests/unit/credential-issuance-invariant.test.ts` discovers issuing calls by scanning and fails the build when one sits outside a handler that runs the rule. A refusal is `invalid_scope` with the offending `ungrantableScopes` (403 on a rotation, audited as `*.rotate_denied` / `scope_not_grantable`); a rotation of an inactive credential still answers `409` first.

`normalizeScopes` dedupes and parses both array and OAuth space-delimited string inputs.

---

## 8. Guard & error model

### 8.1 problem+json, ETags, optimistic concurrency

_Source: `src/lib/http/problem.ts` and `src/lib/api-auth/etag.ts`._

The `/api/v1` surface speaks RFC 7807 **`application/problem+json`** (the admin console uses its own `{ error, message, requestId }` envelope). `problemResponse(code, status, request, options)` maps an internal machine code to a problem document:

- `type` — a stable URN per code (`https://devresponse.com/problems/<code>`), so clients can switch on it.
- `title` — short human summary (from a fixed map).
- `status`, `code` (snake_case machine code), `detail` (never backend exception text), `requestId` (correlates with the `x-request-id` header and audit rows).
- 5xx responses are logged to stdout (OPS-OBS-2) and, when a `cause` is supplied, captured to Sentry (D4).

Optimistic concurrency uses **weak ETags** derived from a row's `updated_at`: `userEtag` builds `W/"<iso>"`; `ifMatchSatisfied` evaluates an inbound `If-Match` (absent = last-write-wins; `*` = any; else exact match), and a stale write is rejected with `412 Precondition Failed`.

### 8.2 The guard — `requireApiPermission`

_Source: `src/lib/api-auth/v1-guard.server.ts`._

Mirrors `requireAdminPermission` but speaks problem+json and exposes the resolved caller for audit + per-credential rate limiting. The authorization decision is identical to the cookie surface: same status/membership gate (`decideSecureAccess`), same **permission ∩ scope** rule. The CSRF/origin guard runs only for **ambient** (cookie) credentials — bearer credentials are non-ambient (`isBearer`), so it does not apply. A permission/scope denial emits an `api.access.denied` audit event and a `403` carrying `detail: "The credential lacks the required permission or scope."`. `requireAccountUser` (`src/lib/account/guard.server.ts`) is the parallel guard for the `account.*` self-service surface.

---

## 9. Secret handling

_Cross-reference: [SECURITY.md → Handling of secrets](../SECURITY.md#handling-of-secrets) and [API Reference §9](./api.md#8-secret-handling-notes)._

- API-key and OAuth-client secrets are returned **once** at creation/rotation and stored only as SHA-256 hashes. There is **no** endpoint to retrieve a secret again — losing it means rotating.
- Never log or echo a plaintext credential. Audit events record metadata only (credential id / `jti` / `client_id`, scopes, grant type) — never the secret.
- The JWT signing key (`API_JWT_PRIVATE_KEY`) is an env/KMS-referenced Ed25519 private JWK, independent from `SSO_HANDOFF_PRIVATE_KEY`. Only the public half ever leaves the server (JWKS).
- Secret comparison for OAuth clients is constant-time (`timingSafeHexEqual`, P2-3).

---

## 10. Enablement, rate limiting & security properties

### 10.1 Dark by default — how to enable

_Source: `src/lib/env.ts`; full reference in [Configuration](./configuration.md#machine-api-credentials-both-paths-dark-by-default)._

Both paths default **OFF**. With neither flag set, a bearer token on `/api/v1` resolves to `null` (401) and the token endpoint returns `unsupported_grant_type`.

| Variable | Default | Purpose |
| --- | --- | --- |
| `API_KEYS_ENABLED` | off | Master switch for the API-key path |
| `API_KEY_ENV_TAG` | `live` | Stamped into the key prefix (`drk_<tag>_…`) |
| `API_KEY_DEFAULT_TTL_DAYS` | unset | UI default key lifetime (unset = no default expiry) |
| `API_JWT_ENABLED` | off | Master switch for JWT access tokens + JWKS |
| `API_JWT_PRIVATE_KEY` | unset | Ed25519 private JWK (JSON). **Required** when `API_JWT_ENABLED` |
| `API_JWT_KID` | thumbprint | Optional explicit key id |
| `API_JWT_PREVIOUS_PRIVATE_KEY` / `API_JWT_PREVIOUS_KID` | unset | Previous key for the rotation overlap (§6.4) |
| `API_JWT_ISSUER` | `BETTER_AUTH_URL` | JWT `iss` |
| `API_JWT_AUDIENCE` | `devresponse-api` | JWT `aud` |
| `API_JWT_ACCESS_TTL_SECONDS` | `900` | Token lifetime, capped ≤ 3600 |

`src/lib/env.ts` fails **at boot** (not at first mint) if `API_JWT_ENABLED` is set without `API_JWT_PRIVATE_KEY`, or if `API_JWT_PRIVATE_KEY` / `API_JWT_PREVIOUS_PRIVATE_KEY` is set but is not a well-formed Ed25519 private JWK; the Node boot hook (`src/lib/env-signing-keys.server.ts`) then imports both and refuses an `x` that is not `d`'s public half (F-22). If the keys still fail to load at runtime, `verifyAccessToken` throws a `JwtKeyMaterialError` and the request ends in a logged 500, not a 401 blaming the client's token. `POST /auth/token` and `GET /jwks.json` answer a problem+json 500 the same way. `API_JWT_ISSUER`, when set, must be an http(s) origin with no trailing slash.

### 10.2 Rate limiting

- **Per-credential mutations** — `enforceApiRateLimit` keys the bucket on the credential when bearer, else the principal, so one noisy key cannot exhaust the principal's whole budget. For a JWT the credential is the key or client it was minted from (the `cid` row id), so minting a fresh token does not open a fresh bucket, and an API key's direct calls, its tokens and the MCP gateway's exchanged tokens share one (F-73). Keyed on the `jti` before, each mint bought a new 30-mutation burst, about 16 mutations a second per instance at the token endpoint's rate instead of 1. Only a legacy token with no `cid` is keyed on its `jti`. Returns a problem+json `429` with `Retry-After`. The self-service key routes (`/api/v1/me/api-keys`, revoke and rotate) are keyed per **principal** instead: keyed per credential, every key minted there would bring a fresh bucket for minting the next. Every v1 `429`, these and the token endpoint's included, is built by `rateLimitedProblemResponse`: its `retryAfter` and `Retry-After` are the refusing bucket's own wait, and it is counted in `devresponsekit_rate_limit_denials_total{scope}` (F-130; the key routes answered a fixed `Retry-After: 2`, and only the token endpoint's 429 was counted).
- **Token endpoint** — none of its layers is keyed on an unverified client-supplied value (P2-4, review #11). Before the body is read, a **wide per-trusted-IP** bucket (300 burst, then 5 a second, as `/api/mcp` has) bounds how many bodies one address can make it read. Then, before any credential is looked up: a **strict per-trusted-IP** bucket (10 burst, then one every 2 seconds; the IP is derived from a trusted proxy hop, `TRUSTED_PROXY_COUNT`, not the spoofable leftmost `X-Forwarded-For`), then a coarse **global floor** independent of the request. The floor is charged only for a request the IP bucket admitted (F-18). When it was checked first, every request an IP bucket then refused still spent a deployment-wide token, so one IP sending about 5 requests a second held the floor at zero and every tenant's token mint got `429`. A request the floor refuses has still spent one token from its own IP's bucket; that is the accepted cost of the order. The body is read between the two per-IP buckets, through a 16 KiB byte cap: a larger one is `413 payload_too_large`, refused without being buffered (F-78). A **session grant** whose cookie value carries this deployment's own signature (`signedSessionToken`, one HMAC and no lookup) takes from a **per-session** bucket (10 burst, then one every 2 seconds, keyed on a digest of the token) instead of the strict per-IP one and the floor. The Voice UI's server sends every person's grant from its one address, so in the per-IP bucket ten page loads in a row left everyone else without a token, and with an empty page, for some seconds. Nobody can sign a value to get a bucket, a wrong signature takes from the per-IP bucket like any other guess, and one address still gets at most the wide bucket's 5 a second. Only **after** the credential verifies does a **per-credential** bucket (keyed on the verified `client_id` / API-key id) apply, giving each credential a fair share behind a shared egress IP. Because the public `client_id` never reaches a limiter key before verification, a remote party who merely knows a victim's id cannot drain the victim's budget with wrong secrets, rotating ids cannot escape the per-IP bucket, and unknown ids never allocate limiter entries. Denials return a problem+json `429` with `Retry-After` and count toward the `devresponsekit_rate_limit_denials_total{scope="api.token"}` metric.
- **Where the buckets live (review #98).** The **pre-auth** buckets (the two per-IP ones, the global floor and the per-session one) are **shared across instances**. `consumeSourceThenGlobal` (`src/lib/http/rate-limit-tiered.server.ts`) takes the strict per-IP one and the floor in that order, and MCP registration and the CSP sink use it too. Each consume goes through `consumeSharedToken` (`src/lib/http/rate-limit-shared.server.ts`), which refills and consumes in one atomic `INSERT … ON CONFLICT DO UPDATE … WHERE … RETURNING` against `app_rate_limits` (migration `0006`), so on a serverless platform — one process per invocation — the floor is still one floor. An in-memory bucket there was per lambda, which multiplied the "deployment-wide" budget by the invocation count. The **per-credential** bucket stays in-process: it only exists after the credential verified, so its fan-out is bounded by the credentials the caller holds. If the database is unreachable the shared primitive falls back to the in-process bucket for a 30 s cool-down, logs a structured warning and increments `devresponsekit_rate_limit_shared_fallbacks_total{scope}` — it never fails open silently and never turns a DB blip into a 5xx on the token endpoint.

### 10.3 Security properties (summary)

- **Confidentiality at rest** — no plaintext secret is ever stored; JWTs hold no server secret.
- **Least privilege** — `scopes ∩ owner permissions`, enforced at both creation and use; no credential out-scopes its creator (§7).
- **Tenant isolation** — credentials act in their bound org, not the active-org cookie (MACHINE-1).
- **Revocation completeness** — keys/clients via `status`; a Better Auth ban immediately stops all of a user's machine credentials **including outstanding JWTs** (AUTH-1), and `unban` restores them. Every JWT request re-reads its source credential (the `cid` claim), so revoking or rotating the key or client retires its outstanding tokens on their next request (§6.5). There is no per-token (`jti`) denylist: it was removed rather than wired, and banning the owner is the principal-wide kill switch.
- **Side-channel resistance** — constant-time secret comparison (P2-3).
- **Auditability** — every issuance, admin permission/scope denial (`api.access.denied`) and mutation writes an audit event with a `requestId` that matches the response `x-request-id` header. A successful read, a refused token, an `account.*` scope denial, a status or membership refusal and a `429` write none (F-76).

---

_See also: [API Reference & Clients](./api.md) · [Configuration](./configuration.md) · [SECURITY.md](../SECURITY.md)._
