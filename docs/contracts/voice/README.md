# DevResponse Voice token contract (kit copy)

`kit-token.json` is the kit's copy of the token contract between DevResponse Kit
and DevResponse Voice. Voice owns it (`packages/contracts/spec/kit-token.json` in
`devresponse/devresponsevoice`); the kit cannot import Voice's packages, so it
keeps this byte-for-byte copy and its tests check the kit against it.

| Field | Value |
| --- | --- |
| Spec `version` | 3 |
| Copied from | `devresponse/devresponsevoice` `main` at `2d9a15b6641d578c0375e9b5a708b1f24bbbe0ab` |
| SHA-256 of the file | `290a53faf4b96f73a1410605b74ee7b528f702111b41f5b5a534817b3d38097f` |

`tests/unit/voice-kit-token-spec.test.ts` fails when the file's version or
fingerprint differs from this table's, so a copy is never changed by hand.

## Taking a new version

A change to the spec reaches the kit as a Voice contract change request that
names W1-KIT. Take it in its own kit pull request:

1. Copy the new file over `kit-token.json` unchanged (Prettier skips it).
2. Update the table above and the pinned version and fingerprint in that test.
3. Make the kit pass the tests again, adding one for each new rule.

## Where each rule is built

| Rule | Where |
| --- | --- |
| Permissions and operator keys (6) | `src/lib/voice/permissions.ts`, `src/lib/voice/operator-keys.server.ts`, migration `0003-voice-permissions.sql` |
| Active member, audience, lifetime, scope, operator keys in tokens, `cid`, `sub` (1 to 7, 13) | `src/lib/voice/token.ts`, `mintVoiceToken` in `src/app/api/v1/auth/token/route.ts`, `mintVoiceAccessToken` in `src/lib/api-auth/jwt.server.ts` |
| Session grant (8) | the `session` branch of the token route; `getSessionByCookieValue` in `src/lib/auth-guard.ts` |
| Resource (9) | `src/lib/api-auth/resources.ts`, `VOICE_PUBLIC_ORIGIN` |

ADR-0003 in [docs/architecture.md](../../architecture.md#adr-0003--devresponse-voice-permissions-and-tokens)
records the decisions taken where the spec leaves a choice.
