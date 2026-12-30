-- 0006: an organization's plan as a role (ADR-0006 in docs/architecture.md).
--
-- Expand only: eight new catalog rows, one new table, one partial unique index, and links for roles that already hold
-- the matching Voice permission. No key is taken away, and no build before this one reads any of it.
--
-- 1. The keys that depend on a plan. Key and description MUST match `VOICE_PLAN_PERMISSION_CATALOG`
--    (src/lib/voice/plan-permissions.ts) verbatim (tests/unit/voice-plan-permissions.test.ts).
insert into app_permissions (key, description) values
  ('voice.plan.texts', 'Send and answer text messages, when the organization''s plan includes them'),
  ('voice.plan.email', 'Send and answer email, when the organization''s plan includes it'),
  ('voice.plan.contacts', 'Keep contacts, when the organization''s plan includes them'),
  ('voice.plan.webhooks', 'Set up webhooks, when the organization''s plan includes them'),
  ('voice.plan.outbound', 'Place outbound calls, when the organization''s plan includes them'),
  ('voice.plan.campaigns', 'Run calling campaigns, when the organization''s plan includes them'),
  ('voice.plan.own_keys', 'Use the organization''s own vendor keys, when its plan includes them'),
  ('voice.plan.one_time_codes', 'Send one-time codes for other systems, when the organization''s plan includes them')
on conflict (key) do nothing;

-- 2. Which plan role an organization holds. Only `PUT /api/v1/organizations/{id}/plan` writes it. The version is
--    Voice's: a repeat or a late older call changes nothing. A plan role that an organization holds can't be deleted.
create table if not exists app_organization_plans (
  organization_id uuid primary key references app_organizations(id) on delete cascade,
  role_id uuid not null references app_roles(id),
  version bigint not null check (version > 0),
  ends_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists idx_app_organization_plans_role on app_organization_plans (role_id);

-- 3. At most one active client with this scope, as for the two other platform scopes (0004, 0005).
-- compat: expand — no client can hold platform.plans.write before this release (the scope is new and outside the catalog), so no existing row can conflict, and older builds never write it.
create unique index if not exists app_oauth_clients_one_plans_client
  on app_oauth_clients ((true))
  where status = 'active' and scopes = array['platform.plans.write']::text[];

-- 4. Whoever may already do the work may use the feature once the plan has it: without this, nobody in an
--    organization that exists today would hold the new keys, whatever it buys.
insert into app_role_permissions (role_id, permission_id)
select distinct rp.role_id, target.id
from app_role_permissions rp
join app_permissions held on held.id = rp.permission_id
join (values
  ('voice.calls.manage', 'voice.plan.texts'),
  ('voice.calls.manage', 'voice.plan.email'),
  ('voice.calls.manage', 'voice.plan.contacts'),
  ('voice.outbound.manage', 'voice.plan.contacts'),
  ('voice.outbound.manage', 'voice.plan.outbound'),
  ('voice.outbound.manage', 'voice.plan.campaigns'),
  ('voice.outbound.manage', 'voice.plan.one_time_codes'),
  ('voice.credentials.manage', 'voice.plan.own_keys'),
  ('voice.credentials.manage', 'voice.plan.webhooks')
) as pair(held_key, plan_key) on pair.held_key = held.key
join app_permissions target on target.key = pair.plan_key
on conflict do nothing;
