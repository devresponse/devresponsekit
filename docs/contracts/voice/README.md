# DevResponse Voice token contract (kit copy)

`kit-token.json` is the kit's copy of the token contract between DevResponse Kit
and DevResponse Voice. Voice owns it (`packages/contracts/spec/kit-token.json` in
`devresponse/devresponsevoice`); the kit cannot import Voice's packages, so it
keeps this byte-for-byte copy and its tests check the kit against it.

| Field | Value |
| --- | --- |
| Spec `version` | 5 |
| Copied from | `devresponse/devresponsevoice` `main` at `508944076c6b07dbb8a19896d5f6b7fe3b954b17` |
| SHA-256 of the file | `ba7d6515d091a7a9e8515719c6999cb0d0f4ea8107bcfa0e0fe41357e3365817` |

`tests/unit/voice-kit-token-spec.test.ts` fails when the file's version or
fingerprint differs from this table's, so a copy is never changed by hand.

## Taking a new version

A change to the spec reaches the kit as a Voice contract change request that
names W1-KIT. Take it in its own kit pull request:

1. Copy the new file over `kit-token.json` unchanged (Prettier skips it).
2. Update the table above and the pinned version and fingerprint in that test.
3. Make the kit pass the tests again, adding one for each new rule.

## Where each rule is built

Rules are numbered by their position in the spec's `rules` array, counting from 1. (Voice's W1-KIT brief counts from 0, so its rule 5 is rule 6 here.)

| Rule | Where |
| --- | --- |
| Permissions and operator keys (6) | `src/lib/voice/permissions.ts`, `src/lib/voice/operator-keys.server.ts`, migration `0003-voice-permissions.sql` |
| Active member, audience, lifetime, scope, operator keys in tokens, `cid`, `sub` (1 to 7, 15) | `src/lib/voice/token.ts`, `mintVoiceToken` in `src/app/api/v1/auth/token/route.ts`, `mintVoiceAccessToken` in `src/lib/api-auth/jwt.server.ts` |
| Session grant (8) | the `session` branch of the token route; `getSessionByCookieValue` in `src/lib/auth-guard.ts` |
| Token exchange for Voice's connectors (9, 10) | `connectedAppGrant` in the token route; `src/lib/voice/connected-app.server.ts`, `src/lib/voice/connector.ts` |
| Resource (11) | `src/lib/api-auth/resources.ts`, `VOICE_PUBLIC_ORIGIN` |
| Platform client (12) | `src/lib/voice/platform-scope.ts`, `platform-client.server.ts`, `platform-lookup.server.ts`; `allowPlatformLookup` in `src/lib/api-auth/resolve-caller.server.ts`; the platform checks in the token route and in `src/app/api/v1/admin/oauth-clients/` |
| Organization status, deleted organizations, the three lists (13, 14) | `src/lib/voice/organization-lookup.server.ts`, `src/app/api/v1/organizations/[id]/route.ts`, migration `0004-voice-deleted-organizations.sql` |
| One user ID (15) | `readVoiceUser` and the platform path of `src/app/api/v1/users/[id]/route.ts` |
| The key for another product's server (16) | `VOICE_PRODUCT_PERMISSIONS` in `src/lib/voice/permissions.ts`, migration `0007-voice-enrolments-permission.sql` |

ADR-0003 in [docs/architecture.md](../../architecture.md#adr-0003--devresponse-voice-permissions-and-tokens)
records the decisions taken where the spec leaves a choice.
