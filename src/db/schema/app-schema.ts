import type { ColumnType, Generated, Insertable, Selectable, Updateable } from "kysely";

/*
 * Application-managed Kysely schema.
 *
 * Better Auth owns its own tables (user, account, session, verification, ...)
 * and is configured separately. These types describe the *application*
 * tables defined by the core migrations, `migrations/0001-initial-schema.sql`
 * and `migrations/0002-release.sql`.
 *
 * Roles, memberships, permissions, and account status MUST live here so
 * that authorization decisions are made against application data and not
 * against Better Auth core tables.
 */

/*
 * `timestamptz` columns: pg hands them back as `Date`, and a write takes a
 * `Date` or an ISO string. Each alias is ONE `ColumnType`, never wrapped in
 * Kysely's `Generated<…>` (F-131). `Generated<T>` is itself
 * `ColumnType<T, T | undefined, T>`, so `Generated<Timestamp>` nested one
 * ColumnType inside another and the column selected as the inner wrapper
 * rather than `Date`. That forced `as unknown as Date` casts at every read
 * and made a typed `where` or `set` refuse a plain `Date`, so those went
 * untyped as well. Pinned by tests/unit/app-schema-types.test.ts.
 */
/** `not null default now()`: an insert may omit it. */
type GeneratedTimestamp = ColumnType<Date, Date | string | undefined, Date | string>;
/** No default: an insert must supply it, unless the column is `Timestamp | null`. */
type Timestamp = ColumnType<Date, Date | string, Date | string>;
type Json = ColumnType<unknown, string | unknown, string | unknown>;

export interface AppOrganizationsTable {
  id: Generated<string>;
  slug: string;
  name: string;
  status: ColumnType<string, string | undefined, string>;
  is_default: ColumnType<boolean, boolean | undefined, boolean>;
  created_at: GeneratedTimestamp;
  updated_at: GeneratedTimestamp;
}

/**
 * One row per organization the kit has deleted (0004, ADR-0003): its ID and
 * last name, written by a trigger in the deleting transaction. DevResponse
 * Voice's organization lookup answers `deleted` from it, and a trigger on
 * `app_organizations` refuses to give a recorded ID to a new organization.
 * The runtime role only reads it.
 */
export interface AppDeletedOrganizationsTable {
  id: string;
  name: string;
  deleted_at: GeneratedTimestamp;
}

/**
 * One row per organization that an application makes and keeps through
 * `PUT /api/v1/organizations/{id}` (0005, ADR-0005), with the application's
 * version of its newest state.
 */
export interface AppProvisionedOrganizationsTable {
  organization_id: string;
  version: ColumnType<string, number, number>;
  created_at: GeneratedTimestamp;
  updated_at: GeneratedTimestamp;
}

/** The plan role an organization holds (0006, ADR-0006), with Voice's version of the newest one. */
export interface AppOrganizationPlansTable {
  organization_id: string;
  role_id: string;
  version: ColumnType<string, number, number>;
  ends_at: ColumnType<Date | null, Date | null, Date | null>;
  created_at: GeneratedTimestamp;
  updated_at: GeneratedTimestamp;
}

export interface AppProviderOrganizationsTable {
  id: Generated<string>;
  organization_id: string;
  provider: string;
  provider_organization_key: string;
  display_name: string | null;
  created_at: GeneratedTimestamp;
}

/**
 * Runtime-configurable per-organization signup/authentication policy.
 * The row with `organization_id = null` is the single
 * platform default; an org row is a COMPLETE policy override (no per-field
 * inheritance). For the two array columns NULL is a meaningful value —
 * `allowed_auth_methods` NULL = every enabled method, and
 * `auto_approve_email_domains` NULL = no domain auto-approval — while row
 * absence means "inherit the platform default entirely". Resolution lives in
 * `src/lib/auth-policy.server.ts`.
 */
export interface AppOrganizationAuthSettingsTable {
  id: Generated<string>;
  organization_id: string | null;
  require_email_verification: boolean;
  signup_approval_mode: string;
  allowed_auth_methods: ColumnType<string[] | null, string[] | null | undefined, string[] | null>;
  auto_approve_email_domains: ColumnType<
    string[] | null,
    string[] | null | undefined,
    string[] | null
  >;
  updated_by: ColumnType<string | null, string | null | undefined, string | null>;
  created_at: GeneratedTimestamp;
  updated_at: GeneratedTimestamp;
}

/**
 * Organization invitations. `token_hash` is the SHA-256 of
 * the single-use accept secret — the plaintext exists only inside the
 * invitation email. Status lifecycle: `pending` → `accepted` | `revoked`;
 * a `pending` row past `expires_at` is treated as expired at read time
 * (`expired` is reserved for explicit sweeps). One pending row per
 * (organization, email) — enforced by a partial unique index.
 */
export interface AppOrganizationInvitationsTable {
  id: Generated<string>;
  organization_id: string;
  email: string;
  role_id: ColumnType<string | null, string | null | undefined, string | null>;
  token_hash: string;
  status: ColumnType<string, string | undefined, string>;
  invited_by: ColumnType<string | null, string | null | undefined, string | null>;
  expires_at: ColumnType<Date, Date | string, Date | string>;
  accepted_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  accepted_app_user_id: ColumnType<string | null, string | null | undefined, string | null>;
  revoked_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  revoked_by: ColumnType<string | null, string | null | undefined, string | null>;
  created_at: GeneratedTimestamp;
  updated_at: GeneratedTimestamp;
}

export interface AppUsersTable {
  id: Generated<string>;
  better_auth_user_id: string;
  primary_email: string;
  display_name: string | null;
  status: ColumnType<string, string | undefined, string>;
  status_reason: string | null;
  preferred_locale: ColumnType<string, string | undefined, string>;
  created_at: GeneratedTimestamp;
  updated_at: GeneratedTimestamp;
  deactivated_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  deactivated_by: ColumnType<string | null, string | null | undefined, string | null>;
  deactivated_reason: ColumnType<string | null, string | null | undefined, string | null>;
}

export interface AppOrganizationMembershipsTable {
  id: Generated<string>;
  organization_id: string;
  app_user_id: string;
  status: ColumnType<string, string | undefined, string>;
  source_provider: string | null;
  provider_organization_key: string | null;
  /**
   * Snapshot of the membership status taken when an admin soft-deleted
   * the owning user (docs/admin-manager.md §8.1). Set by the cascade in DELETE
   * `/api/administrator/users/[id]` and read back by `/restore`, which keeps
   * it only on a membership it brings back `pending_approval`, as the marker
   * that sign-in re-evaluation leaves that one to an approver (F-152). Every
   * write that sets the membership's status clears it. NULL outside that
   * lifecycle.
   */
  pre_deactivation_status: ColumnType<string | null, string | null | undefined, string | null>;
  created_at: GeneratedTimestamp;
  updated_at: GeneratedTimestamp;
}

export interface AppRolesTable {
  id: Generated<string>;
  organization_id: string | null;
  key: string;
  name: string;
  description: string | null;
  created_at: GeneratedTimestamp;
}

export interface AppPermissionsTable {
  id: Generated<string>;
  key: string;
  description: string | null;
}

export interface AppRolePermissionsTable {
  role_id: string;
  permission_id: string;
}

export interface AppUserRolesTable {
  app_user_id: string;
  organization_id: string;
  role_id: string;
  /**
   * Mirror of the role's own `app_roles.organization_id`, maintained by the
   * `trg_app_user_roles_bind_role_org` trigger (migration 0005, review #218)
   * — never set by application code. Pinned to `app_roles (id, organization_id)`
   * by a composite FK and to `organization_id` by a CHECK, so an org-scoped
   * role cannot be assigned inside another org; NULL for a global role.
   */
  role_organization_id: Generated<string | null>;
  created_at: GeneratedTimestamp;
}

/** Organization group — a cohort within one org that bundles roles (ADR-0002). */
export interface AppGroupsTable {
  id: Generated<string>;
  organization_id: string;
  key: string;
  name: string;
  description: string | null;
  created_at: GeneratedTimestamp;
  updated_at: GeneratedTimestamp;
}

/**
 * Roles a group confers. `organization_id` is the org of BOTH the group and
 * the role — composite FKs to `app_groups (id, organization_id)` and
 * `app_roles (id, organization_id)` (migration 0005, review #218) make a
 * cross-org or global role unrepresentable; the route layer's same-org check
 * is now the first line of defence, not the only one. It is `Generated`
 * because a BEFORE trigger derives it from the group when an insert omits it
 * (the pre-0005 build's shape — Deployment §2 forward-compat); the route
 * still writes it explicitly so a wrong value fails on the FK, not silently.
 */
export interface AppGroupRolesTable {
  group_id: string;
  role_id: string;
  organization_id: Generated<string>;
}

/** Users that belong to a group. */
export interface AppGroupMembershipsTable {
  group_id: string;
  app_user_id: string;
  created_at: GeneratedTimestamp;
}

export interface AppEnterpriseApplicationsTable {
  id: string;
  organization_id: string | null;
  label: string;
  description: string | null;
  origin: string;
  subdomain: string;
  sso_audience: string;
  status: ColumnType<string, string | undefined, string>;
  sort_order: ColumnType<number, number | undefined, number>;
  created_at: GeneratedTimestamp;
}

export interface AppSsoHandoffNoncesTable {
  jti: string;
  app_user_id: string;
  target_application_id: string;
  expires_at: Timestamp;
  consumed_at: Timestamp | null;
  created_at: GeneratedTimestamp;
}

export interface AppAuditEventsTable {
  id: Generated<string>;
  event_type: string;
  outcome: string;
  actor_better_auth_user_id: string | null;
  app_user_id: string | null;
  organization_id: string | null;
  target_application_id: string | null;
  provider: string | null;
  email: string | null;
  ip_address: string | null;
  user_agent: string | null;
  reason: string | null;
  /**
   * Correlation id (UUID) shared with the originating request's
   * `x-request-id` response header. May be NULL on older rows written
   * before request-id correlation was recorded.
   */
  request_id: ColumnType<string | null, string | null | undefined, string | null>;
  metadata: Json;
  created_at: GeneratedTimestamp;
}

export interface AppEmailTemplatesTable {
  id: Generated<string>;
  key: string;
  locale: ColumnType<string, string | undefined, string>;
  subject: string;
  body_html: string;
  body_text: string | null;
  description: string | null;
  created_at: GeneratedTimestamp;
  updated_at: GeneratedTimestamp;
}

/**
 * Outbox-first email log (specs.md §35): every outbound email is
 * inserted here before any delivery attempt. `status` lifecycle:
 * `pending` → `sent` | `failed` (provider configured) or `logged`
 * (no provider configured — recorded only).
 */
export interface AppOutboxTable {
  id: Generated<string>;
  /**
   * Owning tenant (ADR-0001). Null when the email is platform/system-level
   * or cannot be attributed to a single org (e.g. a user with memberships in
   * more than one org) — such rows are visible to SUPERADMIN only. When set,
   * an org admin of that org may read the row.
   */
  organization_id: ColumnType<string | null, string | null | undefined, string | null>;
  template_key: string | null;
  to_email: string;
  from_email: string;
  subject: string;
  /**
   * REDACTED rendering (review #21): reset / verification / invitation tokens
   * are replaced by `[redacted]` before insert, because these columns (and
   * `variables`) feed the org-scoped administrator outbox API.
   */
  body_html: string;
  body_text: string | null;
  variables: Json;
  /**
   * The UNREDACTED `{ subject, html, text }` the retry worker delivers
   * (0003). Set only when redaction changed the stored copy, nulled once the
   * row is terminal (`sent` / `failed`). DB-only: never selected by an
   * administrator route — see `src/lib/email/outbox-secrets.ts`.
   */
  delivery_payload: ColumnType<unknown, string | null | undefined, string | null>;
  status: ColumnType<string, string | undefined, string>;
  provider: string | null;
  provider_message_id: ColumnType<string | null, string | null | undefined, string | null>;
  error: ColumnType<string | null, string | null | undefined, string | null>;
  related_better_auth_user_id: string | null;
  /** Delivery attempts made so far (0001 baseline rows default to 0). */
  attempts: ColumnType<number, number | undefined, number>;
  /** When the row is next eligible for a delivery attempt; null once terminal. */
  next_attempt_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  last_attempt_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  created_at: GeneratedTimestamp;
  sent_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
}

export interface AppUserLocalePreferencesTable {
  app_user_id: string;
  locale: ColumnType<string, string | undefined, string>;
  time_zone: string | null;
  date_format: string | null;
  number_format_locale: string | null;
  created_at: GeneratedTimestamp;
  updated_at: GeneratedTimestamp;
}

/**
 * Machine API keys (design docs/design-api-keys-and-tokens.md §4). Only a
 * SHA-256 hash of the plaintext is stored; the key borrows its owner's
 * authority intersected with `scopes`.
 */
export interface AppApiKeysTable {
  id: Generated<string>;
  app_user_id: string;
  organization_id: string | null;
  name: string;
  key_prefix: string;
  key_hash: string;
  scopes: ColumnType<string[], string[] | undefined, string[]>;
  status: ColumnType<string, string | undefined, string>;
  expires_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  last_used_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  last_used_ip: ColumnType<string | null, string | null | undefined, string | null>;
  created_by: string | null;
  created_at: GeneratedTimestamp;
  revoked_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  revoked_by: ColumnType<string | null, string | null | undefined, string | null>;
  revoked_reason: ColumnType<string | null, string | null | undefined, string | null>;
}

/** OAuth2 client-credentials principals (named machine identities). */
export interface AppOauthClientsTable {
  id: Generated<string>;
  client_id: string;
  client_secret_hash: string;
  app_user_id: string;
  organization_id: string | null;
  name: string;
  scopes: ColumnType<string[], string[] | undefined, string[]>;
  status: ColumnType<string, string | undefined, string>;
  created_at: GeneratedTimestamp;
  created_by: string | null;
  revoked_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  revoked_by: ColumnType<string | null, string | null | undefined, string | null>;
  /**
   * When the secret was last rotated (0004). Tokens with an `iat` before this
   * stamp were minted with the OLD secret and are refused (review #43).
   */
  secret_rotated_at: ColumnType<
    Date | null,
    Date | string | null | undefined,
    Date | string | null
  >;
}

/** Revocation list for stateless JWT access tokens killed before `exp`. */
export interface AppRevokedTokensTable {
  jti: string;
  expires_at: Timestamp;
  revoked_at: GeneratedTimestamp;
  reason: string | null;
}

/**
 * Shared token buckets for the pre-auth rate-limit floors (migration 0006,
 * review #98). Written ONLY by the single refill-and-consume statement in
 * `lib/http/rate-limit-shared.server.ts` (raw SQL: the bucket math must run
 * inside `ON CONFLICT DO UPDATE`); typed here so the opportunistic prune and
 * the DB tests can read/delete through Kysely. `tokens` is `numeric` and
 * arrives as a string from pg.
 */
export interface AppRateLimitsTable {
  key: string;
  tokens: ColumnType<string, string | number, string | number>;
  updated_at: Timestamp;
}

export interface AppDatabase {
  app_organizations: AppOrganizationsTable;
  app_deleted_organizations: AppDeletedOrganizationsTable;
  app_provider_organizations: AppProviderOrganizationsTable;
  app_provisioned_organizations: AppProvisionedOrganizationsTable;
  app_organization_plans: AppOrganizationPlansTable;
  app_organization_auth_settings: AppOrganizationAuthSettingsTable;
  app_organization_invitations: AppOrganizationInvitationsTable;
  app_users: AppUsersTable;
  app_organization_memberships: AppOrganizationMembershipsTable;
  app_roles: AppRolesTable;
  app_permissions: AppPermissionsTable;
  app_role_permissions: AppRolePermissionsTable;
  app_user_roles: AppUserRolesTable;
  app_groups: AppGroupsTable;
  app_group_roles: AppGroupRolesTable;
  app_group_memberships: AppGroupMembershipsTable;
  app_enterprise_applications: AppEnterpriseApplicationsTable;
  app_sso_handoff_nonces: AppSsoHandoffNoncesTable;
  app_audit_events: AppAuditEventsTable;
  app_email_templates: AppEmailTemplatesTable;
  app_outbox: AppOutboxTable;
  app_user_locale_preferences: AppUserLocalePreferencesTable;
  app_api_keys: AppApiKeysTable;
  app_oauth_clients: AppOauthClientsTable;
  app_revoked_tokens: AppRevokedTokensTable;
  app_rate_limits: AppRateLimitsTable;
  session: BetterAuthSessionTable;
  user: BetterAuthUserTable;
  account: BetterAuthAccountTable;
  oauthClient: BetterAuthOauthClientTable;
  oauthConsent: BetterAuthOauthConsentTable;
}

/*
 * Better Auth-owned tables, typed READ-ONLY (inserts/updates are
 * `never`) for reporting queries such as the Administrator overview's
 * recent-logins list. All writes to these tables go through the Better
 * Auth API — never through Kysely. Column names are camelCase because
 * Better Auth creates them quoted.
 */
export interface BetterAuthSessionTable {
  id: ColumnType<string, never, never>;
  token: ColumnType<string, never, never>;
  userId: ColumnType<string, never, never>;
  createdAt: ColumnType<Date, never, never>;
  updatedAt: ColumnType<Date, never, never>;
  expiresAt: ColumnType<Date, never, never>;
  ipAddress: ColumnType<string | null, never, never>;
  userAgent: ColumnType<string | null, never, never>;
  impersonatedBy: ColumnType<string | null, never, never>;
}

export interface BetterAuthUserTable {
  id: ColumnType<string, never, never>;
  name: ColumnType<string, never, never>;
  email: ColumnType<string, never, never>;
  emailVerified: ColumnType<boolean, never, never>;
  /** Read by the data-subject export (F-151, `src/lib/user-data/export.server.ts`). */
  image: ColumnType<string | null, never, never>;
  /**
   * App-declared additional field (`user.additionalFields` in auth.ts):
   * true when `emailVerified` was stamped by a waived-verification sign-up
   * policy rather than a mailbox proof (review 2026-09-04 #2). Written only
   * by the `user.create.before` hook; see `auth-verification-waiver.ts`.
   */
  emailVerificationWaived: ColumnType<boolean | null, never, never>;
  createdAt: ColumnType<Date, never, never>;
  /**
   * The admin plugin's ban flags, read (never written) by the REVOKE-2
   * last-superadmin predicate so a banned account's grant stops counting
   * (F-56). `isBanActive` (`src/lib/ban-status.ts`) states the semantics.
   */
  banned: ColumnType<boolean | null, never, never>;
  banExpires: ColumnType<Date | null, never, never>;
}

/**
 * Better Auth's sign-in methods for a user: one `credential` row holding the
 * password hash, one row per linked social provider. Only the columns the
 * data-subject export reads (F-151) are typed; the password hash and the
 * provider tokens are left out on purpose, so no Kysely query can select them.
 */
export interface BetterAuthAccountTable {
  id: ColumnType<string, never, never>;
  userId: ColumnType<string, never, never>;
  providerId: ColumnType<string, never, never>;
  accountId: ColumnType<string, never, never>;
  createdAt: ColumnType<Date, never, never>;
}

/**
 * Apps known to the OAuth provider (ADR-0004), one row per client metadata
 * document. Not the machine API's clients: those are `app_oauth_clients`.
 */
export interface BetterAuthOauthClientTable {
  clientId: ColumnType<string, never, never>;
  name: ColumnType<string | null, never, never>;
}

/** A person's approval of an app; `updatedAt` moves when they approve it again. */
export interface BetterAuthOauthConsentTable {
  id: ColumnType<string, never, never>;
  clientId: ColumnType<string, never, never>;
  userId: ColumnType<string | null, never, never>;
  resources: ColumnType<string[] | null, never, never>;
  scopes: ColumnType<string[], never, never>;
  createdAt: ColumnType<Date, never, never>;
  updatedAt: ColumnType<Date, never, never>;
}

export type AppOrganization = Selectable<AppOrganizationsTable>;
export type NewAppOrganization = Insertable<AppOrganizationsTable>;
export type AppOrganizationUpdate = Updateable<AppOrganizationsTable>;

export type AppUser = Selectable<AppUsersTable>;
export type NewAppUser = Insertable<AppUsersTable>;
export type AppUserUpdate = Updateable<AppUsersTable>;

export type AppEnterpriseApplication = Selectable<AppEnterpriseApplicationsTable>;

export type AppEmailTemplate = Selectable<AppEmailTemplatesTable>;
export type AppOutboxEntry = Selectable<AppOutboxTable>;
export type NewAppOutboxEntry = Insertable<AppOutboxTable>;
