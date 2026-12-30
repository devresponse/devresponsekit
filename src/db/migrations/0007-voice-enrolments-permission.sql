-- 0007: the Voice permission for another DevResponse product's own server
-- (ADR-0003 in docs/architecture.md; the token contract, version 5, last rule).
--
-- `voice.enrolments.manage` opens a business's account in Voice. Key and
-- description MUST match `VOICE_PERMISSION_CATALOG`
-- (src/lib/voice/permissions.ts) verbatim
-- (tests/unit/migration-permission-catalog-sync.test.ts).
--
-- Expand only: one new catalog row. No role receives it, here or in a seed:
-- whoever sets a product up gives it to that product's OAuth client.
insert into app_permissions (key, description) values
  ('voice.enrolments.manage', 'For another DevResponse product''s own server only: open the account of a business that product verified. It counts only in an organization Voice is set up to trust')
on conflict (key) do nothing;
