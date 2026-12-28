-- 0005: organizations that an application makes and keeps (ADR-0005 in docs/architecture.md).
--
-- Expand only: one new table and one partial unique index. No existing row changes.
--
-- 1. Which organizations came through `PUT /api/v1/organizations/{id}`. The call changes only these, so an application
--    can never rename, suspend or fill an organization that the kit's own people made. The version is the
--    application's: a repeat or a late older call changes nothing.
create table if not exists app_provisioned_organizations (
  organization_id uuid primary key references app_organizations(id) on delete cascade,
  version bigint not null check (version > 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- 2. At most one active client with this scope, as for Voice's (0004): the route refuses a second one, and this
--    index closes the race between two registrations at once.
-- compat: expand — no client can hold platform.organizations.provision before this release (the scope is new and outside the catalog), so no existing row can conflict, and older builds never write it.
create unique index if not exists app_oauth_clients_one_provisioning_client
  on app_oauth_clients ((true))
  where status = 'active' and scopes = array['platform.organizations.provision']::text[];
