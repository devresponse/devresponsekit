-- 0003: DevResponse Voice permissions (ADR-0003 in docs/architecture.md).
--
-- The ten `voice.*` keys of the Voice token contract, version 3
-- (docs/contracts/voice/kit-token.json), in its order and with its English
-- descriptions. Key and description MUST match `VOICE_PERMISSION_CATALOG`
-- (src/lib/voice/permissions.ts) verbatim
-- (tests/unit/migration-permission-catalog-sync.test.ts).
--
-- Expand only: new catalog rows. No role receives them here. The seed gives
-- the Platform Administrator role the eight member keys, and no role ever
-- receives `voice.ops.read` or `voice.ops.manage` automatically: only a super
-- admin attaches them, to a role of the operator organization.
insert into app_permissions (key, description) values
  ('voice.calls.read', 'Read calls, transcripts, recordings, messages and appointments. With voice.agents.manage, also delete calls and appointments for good'),
  ('voice.calls.manage', 'Handle calls: read them, update messages, create and change appointments, archive calls. Turning on a reminder call also needs voice.outbound.manage'),
  ('voice.agents.manage', 'Configure agents, their facts and greetings. Also needs voice.billing.manage to buy or release numbers, voice.outbound.manage to change Voice settings, and voice.calls.read to delete call records'),
  ('voice.knowledge.manage', 'Upload, read, reprocess and delete knowledge documents, and search them'),
  ('voice.outbound.manage', 'Run outbound calling: contacts, consents, do-not-call, call tasks and campaigns. Changing Voice settings also needs voice.agents.manage, and a reminder call voice.calls.manage'),
  ('voice.credentials.manage', 'Manage the organization''s own vendor keys and its webhooks, and read its audit log'),
  ('voice.billing.read', 'See plans, the billing account, usage, invoices and billing history'),
  ('voice.billing.manage', 'Buy, change or cancel a plan, set the overage cap and open the billing portal. Buying numbers also needs voice.agents.manage; operator billing changes also need voice.ops.manage'),
  ('voice.ops.read', 'Operator, in the DevResponse organization only: read every organization and the platform''s vendors, jobs and health; act as an organization read-only'),
  ('voice.ops.manage', 'Operator, in the DevResponse organization only: manage organizations, vendors, drills and jobs, and act as an organization. Billing changes also need voice.billing.manage')
on conflict (key) do nothing;
