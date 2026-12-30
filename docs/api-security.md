---
title: "API Security & Third-Party Applications"
description: How to expose the machine API safely and how to secure third-party applications — credential choice, least privilege, verification, revocation, MCP agents, and satellite apps.
group: General
order: 75
---

# API Security & Third-Party Applications

_Audience: **operators** who grant API access to integrations and third parties, and **third-party developers** who build against the platform. This is the practical hardening companion to the [API Reference](./api.md); the canonical mechanism-level design is [Design: API Keys & Access Tokens](./design-api-keys-and-tokens.md). Where this prose and the code disagree, the code wins — fix the doc._

---

## 1. The security model in one page

Every external surface converges on the same five properties, enforced in code rather than by convention:

| Property | Meaning | Where it's enforced |
| --- | --- | --- |
| **Dark by default** | `/api/v1` bearer auth, JWT issuance, the MCP gateway, and agent self-registration are all **off** until explicitly enabled per environment. | `API_KEYS_ENABLED`, `API_JWT_ENABLED`, `MCP_ENABLED`, `MCP_REGISTRATION_ENABLED` — see [Configuration](./configuration.md#machine-api-credentials-both-paths-dark-by-default) |
| **Least privilege by construction** | A credential's effective authority is **`scopes ∩ owner's live permissions`**, checked at every request *and* at minting — no credential can out-scope its creator, and a bearer credential can never mint a broader one. | `src/lib/api-auth/scopes.ts`, `v1-guard.server.ts` ([design §7](./design-api-keys-and-tokens.md#7-scope-model--the-intersection-rule)) |
| **Tenant binding** | A credential acts in the organization it was minted for — never the browser's active-org cookie, and never beyond that org even when its owner is a global superuser. Out-of-scope resources return **404**, not 403. | resolver MACHINE-1 + scope cap MACHINE-2 ([design §3](./design-api-keys-and-tokens.md#3-caller-resolution)) |
| **No plaintext at rest** | Key and client secrets are shown **once** and stored only as SHA-256 hashes; JWTs are stateless and hold no server secret. There is no "show me the secret again" endpoint. | [design §5](./design-api-keys-and-tokens.md#5-api-keys), [§9](./design-api-keys-and-tokens.md#9-secret-handling) |
| **Changes and denials audited** | Issuance, admin permission/scope denials, and mutations write audit events carrying the same `requestId` as the response's `x-request-id` header. The MCP transport and registration routes stamp the header too, including on the `500` a fault answers (a JSON-RPC `-32603`, or RFC 7591 `server_error`), so a `mcp.client.registered` row joins to its `201` (A-12, [observability §1](./observability.md#1-what-ships-today)); the rows of an MCP tool call are written by the `/api/v1` request the gateway makes for it, under that request's own id. A successful read, a refused token, an `account.*` scope denial, a status or membership refusal and a `429` write no audit row (F-76). | `api.access.denied`, `token.issued`, `api_key.created`, … |

Keep those five in mind and the rest of this page is corollaries.

## 2. Which credential should a third party get?

Match the integration shape to the credential — don't default everything to a long-lived API key.

| The third party is… | Give them | Why | Reference |
| --- | --- | --- | --- |
| A server-side integration or scheduled job | An **API key** (`drk_…`) with narrow scopes and an **expiry** | Simplest; hash-verified per request; revocable and rotatable | [API Reference §2](./api.md#2-authentication) |
| A service making many calls, or one you want strong lifecycle control over | An **OAuth client** (`client_credentials`) that exchanges for **short-lived JWTs** | The long-lived secret is only ever presented to the token endpoint; resource calls carry a ≤15-minute token; per-workload down-scoping | [design §2](./design-api-keys-and-tokens.md#2-oauth2-client-credentials-principals), [§6](./design-api-keys-and-tokens.md#6-jwt-access-tokens--jwks) |
| An AI agent (MCP client) | **MCP self-registration** (or an admin-created OAuth client) — zero scopes until approved | Registration is gated, quota'd, and the agent can authenticate but do nothing until an admin grants scopes | [§7 below](#7-third-party-ai-agents-mcp), [API Reference §11](./api.md#11-mcp-agent-gateway-model-context-protocol) |
| A web app on one of your subdomains reusing platform sign-in | A **satellite app** on the SSO handoff (Options A/B), with **database credentials of its own** and a host **outside your `COOKIE_DOMAIN`** | Per-app cookie, per-app secret, ≤60s single-use handoff tokens. A compromise stays contained **only** when its database role cannot reach the primary's tables and its host is one the primary's cookie does not reach | [§8 below](#8-third-party-and-satellite-web-apps), [Satellite Apps Integration Guide §1.1](./integration-satellite-apps.md#11-when-a-or-b-is-actually-contained) |
| An end user automating their own account | Their own key with **`account.*` scopes** only | Self-service surface; needs no `admin.*` grant at all | [design §5.4](./design-api-keys-and-tokens.md#54-the-accountapikeysmanage-scope) |

**Never** hand a third party: a human user's credentials, a cookie session, the `BETTER_AUTH_SECRET`, the `SSO_HANDOFF_PRIVATE_KEY` (a satellite never needs it — it verifies handoffs against the public JWKS), or a wildcard-scoped credential you wouldn't grant them permission-by-permission.

## 3. Operator playbook — granting access safely

1. **Create a dedicated service user per third party.** Never bind a third party's credential to a human's account: credentials inherit their owner's live permissions, so the human's role changes silently change the integration's authority — and off-boarding the human kills the integration. A per-party service user also gives you a clean audit line and an independent kill switch. Don't set or reset its password once its credentials are live: a completed password reset, or an admin setting the password, revokes every key and client that acts as that user (F-10, [§6](#6-revocation--incident-response)).
2. **Bind it to the right organization.** Credentials are org-bound at mint time (MACHINE-1) and confined to that org at use time (MACHINE-2) — a third party serving one tenant must get a credential minted in that tenant, and the binding holds even if the owning account is a platform superuser. If you need cross-tenant machine reach, that is not a thing a credential can be granted; use a human superadmin session, or one credential per tenant. **Check your existing org-less credentials.** A credential minted with no organization (possible only from an unbound superadmin session — `POST /api/v1/admin/oauth-clients` with `organizationId` omitted) resolves against its owner's *earliest* membership and is now confined to that one tenant. If such a credential's owner is a platform superuser it used to reach every tenant; it will now 404 / return empty lists elsewhere. Re-mint one credential per tenant it actually serves.
3. **Grant permissions through a role, then scope the credential to a subset.** Effective authority is the intersection, so use both levers: the service user's role is the ceiling, the credential's scopes narrow it per credential. List scopes explicitly; avoid `.*` wildcards for third parties (a wildcard is grantable only if you hold every key under the prefix, and it silently widens as the catalog grows).
4. **Prefer client-credentials for third parties.** The API key is fine for your own scripts; for an external party, an OAuth client + short-lived JWT means the durable secret transits your network only at token exchange, and every resource call carries a token that dies in minutes.
5. **Set an expiry — this is an operator step, not a default.** `API_KEY_DEFAULT_TTL_DAYS` is **unset out of the box**, so a key minted without an explicit `expiresInDays` lives until revoked. Set it (e.g. `API_KEY_DEFAULT_TTL_DAYS="365"`) on any deployment that issues keys to third parties. Review #202 asked for 365 to be the built-in default; it is knowingly deferred rather than applied, because flipping it would hand every existing deployment's next key an expiry its operator never chose and there is currently no `expiresInDays: null` opt-out — see the comment on the knob in `src/lib/env.ts`. Third-party keys should always expire: renewal is your periodic re-authorization checkpoint. **Recommended for every deployment, not just third-party ones** (review 2026-09-22 F-10): a user whose session is stolen for a minute can mint a key from `/api/v1/me/api-keys`. A password reset now revokes it (see [§6](#6-revocation--incident-response)), but only if the owner notices and resets. A default TTL bounds the key's life when nobody does.
6. **Agree a rotation cadence and use the rotate endpoints.** `POST /api/v1/me/api-keys/{id}/rotate` and `…/admin/oauth-clients/{id}/rotate-secret` swap the secret atomically (the old key is revoked in the same transaction), so rotation is a config update on their side, not an outage.
7. **Watch the audit log and usage stamps.** `last_used_at`/`last_used_ip` on keys, `token.issued` and `api.access.denied` events, and per-request `x-request-id` correlation give you the "is this credential behaving?" view (`admin.audit.read`, or **Administrator → Audit**).
8. **Know your kill switches before you need them** — see [§6](#6-revocation--incident-response).

## 4. Third-party developer obligations (consumer side)

If you are the integrator calling this platform:

- **Store the secret in a secret manager** (or your platform's encrypted env store). The plaintext is shown exactly once; there is no recovery endpoint — losing it means asking for a rotation. Never commit it, never bake it into an image, never put it in a URL or query string.
- **Exchange for down-scoped tokens per workload.** The token endpoint accepts a `scope` parameter that narrows the token to a subset of the credential's scopes ([API Reference §5](./api.md#5-machine-api-apiv1)). A worker that only reads users should run on a `admin.users.read`-only token even if the client is granted more.
- **Keep one credential per app and per environment.** The `drk_live_…` / `drk_test_…` env tag exists so environments don't share secrets; sharing one key across apps destroys the audit trail and makes rotation a multi-team incident.
- **Handle the error model deliberately** ([API Reference §4](./api.md#4-error-model)):
  - `401` — missing/invalid/revoked credential, or the path is disabled server-side (both bearer paths are dark by default). Do not retry with backoff forever; alert.
  - `403` — the scope ∩ permission check failed. This is a **configuration** problem (yours or the operator's), not a transient one.
  - `404` — may mean *out of tenant scope*, not just "doesn't exist" — existence is deliberately not leaked.
  - `412` — your `If-Match` ETag is stale; re-`GET` and reapply your change.
  - `429` — back off per `Retry-After` (with jitter). Mutations are rate-limited **per credential**, so a runaway loop starves only itself; the self-service key routes (`/api/v1/me/api-keys`, revoke and rotate) are the exception and share one bucket per principal ([design §10.2](./design-api-keys-and-tokens.md#102-rate-limiting)).
- **Log the `x-request-id`** of failures and quote it when reporting problems — it matches the operator's audit rows. Never log the `Authorization` header.
- **Pin nothing about token internals.** Treat the JWT as opaque unless you are a resource server (below); its claims, TTL, and `kid` can change within the documented contract.

## 5. Verifying platform JWTs in your own service

If your third-party service *receives* platform-issued JWTs (e.g. the platform calls you, or you operate a sidecar that trusts platform identity), verify them **statelessly against the JWKS** — you need no shared secret:

1. Fetch `GET /api/v1/jwks.json` and cache it (it is served with `Cache-Control: public, max-age=300`). Re-fetch on an unknown `kid` — that is how zero-downtime key rotation reaches you ([design §6.4](./design-api-keys-and-tokens.md#64-key-rotation--verify-only-window)).
2. Require `alg: EdDSA` (Ed25519). Reject anything else — especially `HS256`/`none`.
3. Verify the signature against the JWKS key selected by the token's `kid`.
4. Check `iss` equals the platform's configured issuer (`API_JWT_ISSUER`, default its `BETTER_AUTH_URL`) and `aud` equals the audience of the resource you are (RFC 8707): the v1 machine-API audience is `API_JWT_AUDIENCE` (`devresponse-api` by default) and is what a token request without a `resource` parameter gets; a token requested with `resource=<origin>/api/mcp` carries that identifier as its `aud` instead and is **not** valid at `/api/v1`. An audience mismatch means the token was minted for a different resource — reject it (confused-deputy defense).
5. Check `exp`. Tokens live ≤15 minutes by default (hard-capped at 1 hour), so clock skew tolerance should be small (≤60s).
6. Read authority from the `scope` claim (space-delimited) and tenant from `org` — never infer either from anything else in the request.

**Revocation caveat:** the platform additionally checks, on every request, that the key or client the token was minted from (its `cid` claim) is still active and un-rotated, that its owner is not banned, and that the token uses only scopes the credential still holds — an external verifier can see none of this. A signature-valid, unexpired token you verify locally may already be dead on the platform, or narrower there than its `scope` claim. This is by design and is why the TTL is short: treat your local verification as "valid for at most `exp`", and for high-stakes actions re-check live via `GET /api/v1/me` with the presented token.

## 6. Revocation & incident response

The kill switches, from narrowest to widest — all take effect on the next request (there is no cache to drain):

| To stop… | Do | Effect |
| --- | --- | --- |
| One API key | `DELETE /api/v1/me/api-keys/{id}` (owner) or `/api/v1/admin/api-keys/{id}` (admin), or **rotate** it | Key rejected immediately; rotation replaces it atomically. **Outstanding JWTs minted from the key die on their next request** (`401 credential_revoked`) — every token carries a `cid` claim naming its source credential and the resolver re-reads that row each time |
| One OAuth client | `DELETE /api/v1/admin/oauth-clients/{id}`, or rotate its secret | Client can no longer mint tokens, and its outstanding JWTs die on their next request — revoke kills them all; a secret rotation kills those minted **before** the rotation (`iat` precedes `secret_rotated_at`) |
| One scope of an OAuth client or agent | `PATCH /api/v1/admin/oauth-clients/{id}` with the narrower `scopes`, or **Administrator → Agents → Set scopes** | The client keeps working with what is left. Its outstanding JWTs lose the removed scopes on their next request (`403` where one is needed): the platform caps a token's `scope` claim at the scopes its client holds now (F-71) |
| Outstanding JWTs of a compromised principal | Revoke/rotate the credential (above), or **ban the service user** (Administrator → Users → Ban) | Both take effect on the next bearer request: the credential check retires that credential's tokens; the ban check (AUTH-1) retires every token of the principal, and `unban` restores access with no extra bookkeeping. An MCP agent's service account has no login to ban (409 `not_applicable_to_service_account`): see the agent row below |
| Every credential of a compromised **account** | The owner completes a **password reset** (forgot password), or an admin **sets the password** (`POST /api/administrator/users/{id}/password`, `mode: "set"`) | Every session of the account ends, including those it opened by impersonating someone. Every API key it owns and every OAuth client acting as it is **revoked**, so their JWTs die on their next request, and each gets an `api_key.revoked` / `oauth_client.revoked` audit row with `metadata.reason` `password_reset` / `password_set` (F-10). Credentials the account minted for **other** principals are not touched; find them by the `api_key.created` / `oauth_client.created` rows whose actor is the account. A key or client being created by one of the account's sessions or credentials at that moment is revoked too, or refused with a `401` (`credential_revoked` on `/api/v1`) and a `*.create_denied` audit row with reason `issuing_credential_revoked` (the issuance fence, [design §5.3](./design-api-keys-and-tokens.md#53-lifecycle)). Unlike a ban, this is permanent: new credentials must be issued. A self-service password **change** revokes no credential |
| Every credential of a **departed** user | **Soft-delete** the user (Administrator → Users → Delete) | The ban ends their sessions, and every API key they own and every OAuth client acting as them is **revoked** (`metadata.reason` `owner_deleted`, I-19). **Restore** does not bring them back: a restored user needs new credentials |
| One agent (MCP) | **Administrator → Agents → Revoke** (revokes the client), or **block** its service account (Administrator → Users) to stop it and keep it | Revoke: the agent's tokens stop minting and outstanding ones die on their next request. Block: its next request, and any token mint, is refused until someone holding `admin.clients.manage` reactivates it. The service account has no Better Auth user, so a ban, soft-delete, restore or password reset does not apply to it: 409 `not_applicable_to_service_account` (F-77, [Admin Manager §8.13](./admin-manager.md#813-mcp-agents)) |
| One app a person connected | The person: **Account → Connected apps → Disconnect**. For all of an account's apps: **block** or suspend it, or set its password | Its refresh token is refused at once, and an access token already issued stops within 15 minutes. Reactivating the account does not reconnect it |
| One satellite web app | Disable or delete its enterprise app (Administrator → Enterprise applications) | New launches are refused at once. On a satellite that runs a kit version with F-82, the sessions its handoffs opened end at once where the primary holds them (a satellite on the primary's database), and otherwise within the satellite's `SSO_SESSION_LIFETIME_HOURS` (default 8) of their handoff, however active; a blocked or banned user loses a satellite session on the same terms. A fork that has not ported F-82 ([Integration Guide §4.3](./integration-satellite-apps.md#43-option-b--table-less-identity)) keeps its handoff sessions rolling, so only a new launch is stopped |
| Everything, one tenant | Deactivate the org / remove the service users' memberships | Token minting re-checks active membership of the bound org |
| Every connected app | Unset `OAUTH_PROVIDER_ENABLED` and redeploy, or take the app's host out of `OAUTH_PROVIDER_CLIENT_HOSTS` | No token is issued or renewed; those already issued stop within 15 minutes |
| Everything, platform-wide | Unset `API_KEYS_ENABLED` / `API_JWT_ENABLED` / `MCP_ENABLED` and redeploy | The surfaces go dark (`401`) regardless of stored credentials |

Notes for a suspected credential leak:

- **Rotate first, investigate second** — rotation is atomic and non-disruptive if the third party can pick up the new secret quickly; revocation is the harder stop.
- JWTs cannot be un-issued individually, but revoking or rotating the credential they were minted from retires them on their next request, and so does banning the owner; they expire within minutes anyway (a token minted from an API key also never outlives that key's `expires_at`). A shared service user (the anti-pattern [§3](#3-operator-playbook--granting-access-safely) step 1 exists to prevent) is therefore no longer a reason to wait out the TTL — rotate the one credential that leaked.
- The audit log's `token.issued` events tell you exactly which tokens were minted from a compromised credential and when; `last_used_ip` on the key tells you from where.
- Report suspected **platform** vulnerabilities via [SECURITY.md](../SECURITY.md) — privately, not in a public issue.

## 7. Third-party AI agents (MCP)

The MCP gateway (`/api/mcp`) is the same machine API behind a protocol adapter — every tool call passes the same `permission ∩ scope` guard, so an agent can never do anything the raw API would refuse ([API Reference §11](./api.md#11-mcp-agent-gateway-model-context-protocol), [Design: MCP Agent Gateway](./design-mcp-agent-gateway.md)). Securing third-party agents:

- **Registration is gated twice.** The gateway (`MCP_ENABLED`) and self-registration (`MCP_REGISTRATION_ENABLED`) are independent dark-by-default switches. With registration off, agents only exist if an admin creates the OAuth client deliberately.
- **Self-registered agents start powerless.** Registration provisions a service account and a **zero-scope** client; in the default `approval` mode the account is parked `pending_approval` and cannot even mint a token. In `open` mode it can authenticate but every tool returns `403` until scopes are granted. Either way, "registered" ≠ "authorized".
- **Abuse is bounded** by a per-IP + deployment-wide rate limit on registration — the deployment-wide floor is charged only for requests the per-IP bucket admitted, so one IP cannot hold it at zero for everyone (F-18); both buckets live in Postgres (`app_rate_limits`), so the floor is one floor across every instance or serverless invocation, not one per process — a per-org quota on **self-registered** agents (`MCP_REGISTRATION_MAX_PER_ORG` — only active clients whose service account holds an active `mcp` membership count, and admin-created clients never do, so neither side can lock the other out), checked **atomically** with the insert under a per-org advisory lock so concurrent requests cannot overshoot it, and a scheduled **reaper** that expires still-pending self-registrations after `MCP_REGISTRATION_PENDING_TTL_DAYS` (default 7) so junk cannot bury a legitimate agent in the console. Note the mode trade-off: in `approval` mode a junk registration is pending — it never consumes quota and the reaper clears it; in `open` mode every registration is active at once and **does** consume quota (the quota is then the hard ceiling on the public endpoint by design), so prefer `approval` mode anywhere the endpoint is reachable by strangers.
- **A caller cannot pick the tenant.** With `MCP_REGISTRATION_DEFAULT_ORG` set, a request naming a different `organization` is refused (same generic error as an unknown org) unless that org is on `MCP_REGISTRATION_ALLOWED_ORGS`. Only a deployment with neither configured accepts any active org — the deliberate open multi-tenant mode.
- **Audience-bound (RFC 8707).** A JWT drives the gateway only if it was requested for it: `resource=<origin>/api/mcp` at the token endpoint mints `aud=<origin>/api/mcp`, which `/api/mcp` requires and `/api/v1` refuses (`401 invalid_token`); a token minted for general `/api/v1` use is refused at the gateway the same way, with a `WWW-Authenticate` challenge naming the resource to request. Both resources are advertised in the discovery metadata (`resource` in the protected-resource document, `resources_supported` in the authorization-server document). `MCP_AUDIENCE_GRACE=1` widens the gateway to legacy v1-audience tokens for a migration window — unset it once every agent has moved. API keys are not audience-bound. When a tool call reaches `/api/v1`, the gateway (which is also the authorization server) exchanges the MCP-audience token for a ≤60 s v1-audience one with the same subject, org and source credential and the caller's resolved scopes (the token's `scope` claim capped at the scopes its source credential holds now, F-71) — narrowing, never widening, and still `permission ∩ scope`-bounded.
- **Govern agents like the service users they are.** Approve, set the scope ceiling, and revoke from **Administrator → Agents** ([Admin Manager §8.13](./admin-manager.md#813-mcp-agents)); remember the intersection rule — a granted scope only becomes effective where the agent's service account also holds the matching permission via a role.
- **Scope agents for reads first.** Tool descriptions carry their required scope, `GET` tools are marked read-only, and `tools/list` shows an agent only the tools its scopes allow. Grant write/destructive scopes to an agent only with the same scrutiny you'd give a human admin — an LLM-driven client can be steered by the content it processes (prompt injection), so its blast radius must be its scope ceiling, not its good intentions. Tool calls are rate-limited per source credential, but a successful read writes no audit row (the trail is the agent's `token.issued` events and a key's `last_used_*`), so grant a read scope only where you would accept that data leaving through the agent.
- **Keep credential minting out of agent sessions.** `createMyApiKey`, `rotateMyApiKey`, `createOauthClient` and `rotateOauthClientSecret` return the new plaintext secret as the tool result, which lands in the model's context and in any transcript the MCP host or model provider keeps. Their descriptions warn the agent, but the safer control is not to grant `account.apikeys.manage` or `admin.clients.manage` to an agent that does not need to mint, and to rotate any secret an agent has seen.
- **Creating a user places a person in the agent's org.** The `createUser` tool (and `POST /api/v1/users` from any credential) enrols the new user in the credential's organization, so it needs `admin.users.update` (or `admin.orgs.manage`) as well as `admin.users.create`, and `admin.users.manage` to create an **active** user; a credential scoped to `admin.users.create` alone is refused with 403 (F-480, [Admin Manager §8.1](./admin-manager.md#81-users)). Grant the approval scope only to an integration that should admit people with no human approving them: a pending user stays pending until someone approves it, whatever the organization's sign-up policy.

### Apps a person connects (OAuth provider)

Different from the agents above: here the owner of an account approves an app such as Claude or ChatGPT to use **your** service for them (ADR-0004 in [architecture.md](./architecture.md#adr-0004--apps-a-person-approves-the-oauth-provider), settings in [configuration.md](./configuration.md#apps-a-person-approves-oauth-provider)). A service that accepts these tokens must, on every request:

- Verify the signature with `<BETTER_AUTH_URL>/api/auth/jwks`, and that `iss` is `<BETTER_AUTH_URL>/api/auth`, `aud` is its own configured `resource`, and `exp` has not passed. The machine API's keys and issuer ([§5](#5-verifying-platform-jwts-in-your-own-service)) are not these.
- Require the scope the operation needs, from `scope`.
- Decide what `sub` (the person) may do from its own data. The token carries no role, organization or email.
- Answer a missing or bad token with 401 and a `WWW-Authenticate` header naming its protected-resource metadata (RFC 9728), which lists the issuer above. Apps start connecting from there.

A block, a password change or a disconnect stops new tokens at once, and a token already issued within 15 minutes.

## 8. Third-party and satellite web apps

For a web application on one of your subdomains that should reuse platform sign-in, the load-bearing decision is the **trust boundary** — full guide: [Satellite Apps — Integration Guide](./integration-satellite-apps.md); design rationale: [Design: Satellite Apps](./design-satellite-apps.md).

- **Third-party or mixed-trust app → SSO handoff (Options A/B).** The satellite keeps its **own** session store, cookie (scoped to its own subdomain), and `BETTER_AUTH_SECRET`; there is **no shared secret at all** — handoff tokens are EdDSA-signed by the primary's private key and the satellite verifies them against the primary's public JWKS (`/api/sso/jwks.json`), and the only bridge is a **single-use, audience-bound, ≤60-second** token. A compromised satellite holds no signing capability, so it can forge no handoff. It is **contained**, impersonating no one on the primary or on sibling apps, only when two more things hold ([Integration Guide §1.1](./integration-satellite-apps.md#11-when-a-or-b-is-actually-contained)):
  - **database credentials of its own**: a Postgres role with no privileges on the primary's schema, either one on a separate cluster or project or a dedicated role that is not the primary's. With credentials that reach the primary's database it can write the auth tables (set a password, grant a role, read a reset token). A new database reached as the primary's role does not change that (roles are cluster-wide, and `CONNECT` is granted to `PUBLIC` by default), and neither does a different `DB_SCHEMA`, which is only a `search_path`.
  - **a host outside the primary's `COOKIE_DOMAIN`**, ideally a different registrable domain. Under it, every visitor's browser sends the satellite the primary's session cookie, which a compromised server replays on the primary. A distinct cookie prefix does not stop that.

  Miss either and the satellite is security-equivalent to Option C below, whatever its option letter: the reference forks' same-database setup, for one, is.
- **Option C (shared `auth` schema) is for first-party, co-trusted apps only.** It shares the parent-domain session cookie and the full `BETTER_AUTH_SECRET` — an XSS or subdomain takeover on *any* app in the fleet then impersonates users everywhere. Never give this model to a third party.
- **The primary stays in control** either way: satellites are registered as enterprise apps (origin + audience allow-listed via `SSO_ALLOWED_ORIGIN_SUFFIXES`), handoff tokens are minted only for registered audiences, and access is revocable centrally: disabling the app or blocking the user on the primary refuses the next launch, and, on a satellite that runs a kit version with F-82 (a fork only once it ports it), an A/B satellite's session ends within `SSO_SESSION_LIFETIME_HOURS` (default 8) of its handoff, or at once where the primary holds its session rows.
- A satellite that also needs to *call the machine API* is just another API client — give it its own credential per [§2](#2-which-credential-should-a-third-party-get); never let it reuse SSO artifacts as API credentials (different keys, different algorithms, different audiences — deliberately).

## 9. Transport & platform hardening

Baseline expectations around the credential layer:

- **TLS everywhere.** Bearer credentials are only as safe as the channel; the app also ships CSP/HSTS-class security headers via `next.config.mjs` — keep them when forking.
- **The origin guard protects the cookie surface, not bearer.** Cookie-session mutations require a trusted `Origin` (CSRF defense); bearer requests are non-ambient so it deliberately does not apply ([design §8.2](./design-api-keys-and-tokens.md#82-the-guard--requireapipermission)).
- **Set `CLIENT_IP_SOURCE` and `TRUSTED_PROXY_COUNT` correctly** ([Configuration](./configuration.md#choosing-the-client-ip-source)). By default (`CLIENT_IP_SOURCE=xff`) rate-limit keys derive the client IP a fixed number of hops from the right of `X-Forwarded-For` (a port suffix is stripped, a hop that is not an IP address counts as none, and an IPv6 client is keyed by its /64, F-16); a wrong count lets an attacker spoof their IP into someone else's bucket (too high) or rate-limits your proxy instead of clients (too low). That model needs an edge that **overwrites or appends to** the client's `X-Forwarded-For`. With **no proxy** in front, or one that only sets `X-Real-IP` or a CDN header, the client's own `X-Forwarded-For` is trusted and every request can claim a fresh address, which defeats every per-IP bucket (only the token endpoint's global floor still holds) and forges the IP on audit rows (F-17). Put an overwriting proxy in front, or name the header your edge sets (`CLIENT_IP_SOURCE=x-real-ip`, `cf-connecting-ip`, …).
- **The token endpoint is defended in depth**: a wide per-trusted-IP bucket before the body is read, a strict per-trusted-IP bucket and then a global floor before anything is looked up, and a per-credential bucket only once the credential has verified — so knowing a victim's public `client_id` cannot lock that client out, rotating ids cannot escape the IP bucket, and spoofed forwarded headers still hit the floor ([design §10.2](./design-api-keys-and-tokens.md#102-rate-limiting)). The floor is charged only for requests the IP bucket admitted, so one IP whose requests are being refused cannot drain it and lock out every tenant (F-18). A `session` grant whose cookie value carries this deployment's own signature takes from a bucket of that session instead of the strict per-IP one and the floor: a satellite's server asks for all its users from one address, and nobody can sign a value to get a bucket. MCP registration and the CSP report sink pair their per-IP bucket and global floor the same way. The pre-auth buckets are **shared across instances** (a Postgres-backed bucket, `app_rate_limits`), so the floor really is deployment-wide on a multi-instance or serverless deployment; if the database is unreachable they fall back to a per-instance bucket and log a warning (`devresponsekit_rate_limit_shared_fallbacks_total` counts it) rather than failing open. The per-credential bucket is in-process — its fan-out is bounded by the credentials the caller holds.
- **Public endpoints cap the request body before they authenticate** (F-78). The token endpoint (16 KiB), `/api/mcp` (1 MiB, behind its own per-IP bucket), MCP registration (64 KiB), the CSP report sink (64 KiB) and the SSO consume POST (16 KiB) read their body through a byte cap, after their limiter: a declared larger body is refused (`413`; the CSP sink still answers `204`) without being read, and an undeclared one stops being read at the cap. Authenticated routes read theirs only after the guard. Vercel caps every body at 4.5 MB; a self-hosted deployment should also set a body limit at its reverse proxy ([Docker §8](./docker.md#8-caveats--known-limitations)).
- **Keep the JWT signing key out of the app's blast radius**: `API_JWT_PRIVATE_KEY` is an env/KMS-referenced Ed25519 private JWK; only its public half is ever served. Rotate it with the two-key overlap window ([design §6.4](./design-api-keys-and-tokens.md#64-key-rotation--verify-only-window)).

## 10. Checklists

**Before enabling the machine API in production**

- [ ] Decide which paths you need (`API_KEYS_ENABLED`, `API_JWT_ENABLED`) — leave the rest dark
- [ ] Generate the Ed25519 signing key into your secret store; set `API_JWT_ISSUER`/`API_JWT_AUDIENCE` deliberately
- [ ] Set `CLIENT_IP_SOURCE` (and, for `xff`, `TRUSTED_PROXY_COUNT`) for your proxy/CDN topology, and never expose the app without a proxy that overwrites that header
- [ ] Confirm `API_KEY_ENV_TAG` (`live`/`test`) matches the environment
- [ ] Know who holds `admin.apikeys.*`, `admin.clients.*`, and `admin.audit.read`

**Per third party you onboard**

- [ ] Dedicated service user, bound to the right org, granted a minimal role
- [ ] Credential scoped to an explicit list (no wildcards), with an expiry
- [ ] Client-credentials + JWT for external parties where practical
- [ ] Rotation cadence agreed; their secret storage confirmed (secret manager, not code)
- [ ] Kill-switch rehearsed: you know which row in [§6](#6-revocation--incident-response) applies

**Per third-party application you host (satellite)**

- [ ] Handoff model (A/B), not the shared schema, unless first-party and co-trusted
- [ ] Registered as an enterprise app; subdomain covered by `SSO_ALLOWED_ORIGIN_SUFFIXES`
- [ ] The satellite has **no** `SSO_HANDOFF_PRIVATE_KEY` (issuer only); the primary's key is distinct from its `API_JWT_PRIVATE_KEY` and per environment
- [ ] Its own `DATABASE_URL` + `BETTER_AUTH_SECRET` (A/B): the URL signs in as a role with no privileges on the primary's schema, on a separate cluster or as a dedicated role that is not the primary's (none of these counts: a new database under the primary's role, a role made in the Neon Console, which joins `neon_superuser`, or a different `DB_SCHEMA`); machine-API credential separate from SSO artifacts
- [ ] Its host outside the primary's `COOKIE_DOMAIN` (A/B), ideally on a different registrable domain

---

_See also: [API Reference & Clients](./api.md) · [Design: API Keys & Access Tokens](./design-api-keys-and-tokens.md) · [Design: MCP Agent Gateway](./design-mcp-agent-gateway.md) · [Satellite Apps — Integration Guide](./integration-satellite-apps.md) · [SECURITY.md](../SECURITY.md)._
