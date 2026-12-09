-- 0004: DevResponse Voice's organization lookup (ADR-0003 in docs/architecture.md;
-- token spec v3 rules 10 and 11, docs/contracts/voice/kit-token.json).
--
-- Expand only: one new table, two triggers and one partial unique index. No
-- existing row changes.
--
-- 1. app_deleted_organizations records each deleted organization's ID and last
--    name. The kit deletes the organization's row, and Voice must still be told
--    `deleted` (200), never 404, for an organization it knew. The row is
--    written by a trigger, so it commits or rolls back with the deletion
--    itself, whichever code path deletes, and the runtime role cannot forge or
--    remove one (it only reads the table: src/db/runtime-privileges.ts).
create table if not exists app_deleted_organizations (
  id uuid primary key,
  name text not null,
  deleted_at timestamptz not null default now()
);

create or replace function app_organizations_record_deletion()
  returns trigger
  language plpgsql
  security definer
  set search_path from current
as $$
begin
  insert into app_deleted_organizations (id, name)
  values (old.id, old.name)
  on conflict (id) do update set name = excluded.name, deleted_at = excluded.deleted_at;
  return old;
end;
$$;

-- Owner-owned and SECURITY DEFINER, so PUBLIC must not hold EXECUTE (the
-- runtime role gets it back from src/db/runtime-privileges.ts).
-- compat: contract — not a contraction: the function is new in this file, so no build, live or rolled back, has ever called it.
revoke all on function app_organizations_record_deletion() from public;

create or replace trigger trg_app_organizations_record_deletion
  after delete on app_organizations
  for each row
  execute function app_organizations_record_deletion();

-- 2. A deleted organization's ID is never given to another organization: Voice
--    keeps the ID as its own org_id, so a reused ID would hand the new tenant
--    the old one's calls. Nothing in the kit sets an organization's ID (the
--    default is gen_random_uuid()), so live code never meets this refusal.
create or replace function app_organizations_refuse_deleted_id()
  returns trigger
  language plpgsql
  set search_path from current
as $$
begin
  if exists (select 1 from app_deleted_organizations d where d.id = new.id) then
    raise exception 'app_organizations: % belonged to a deleted organization and is never reused', new.id
      using errcode = 'unique_violation',
            constraint = 'app_deleted_organizations_pkey';
  end if;
  return new;
end;
$$;

create or replace trigger trg_app_organizations_refuse_deleted_id
  before insert or update of id on app_organizations
  for each row
  execute function app_organizations_refuse_deleted_id();

-- 3. At most one active platform client (rule 10: "one platform OAuth client").
--    The route refuses a second one; this index closes the race between two
--    concurrent registrations.
-- compat: expand — no client can hold platform.voice.lookup before this release (the scope is new and outside the catalog), so no existing row can conflict, and older builds never write it.
create unique index if not exists app_oauth_clients_one_platform_client
  on app_oauth_clients ((true))
  where status = 'active' and scopes = array['platform.voice.lookup']::text[];
