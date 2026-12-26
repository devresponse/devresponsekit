/**
 * DevResponse Voice's connectors: the MCP servers an app such as Claude signs
 * in to (token spec `connectors`, docs/contracts/voice/kit-token.json).
 *
 * The app's token is one the OAuth provider issued after a person approved it
 * (ADR-0004), with a connector as its audience. Voice exchanges it here for a
 * Voice token (ADR-0003). Pure: no IO.
 */

/** The connectors' paths on `VOICE_PUBLIC_ORIGIN`. */
export const VOICE_CONNECTOR_PATHS = {
  organization: "/mcp/voice",
  operator: "/mcp/operator",
} as const;

export type VoiceConnectorKind = keyof typeof VOICE_CONNECTOR_PATHS;

/** RFC 8693 names, as the token endpoint reads them. */
export const TOKEN_EXCHANGE_GRANT = "urn:ietf:params:oauth:grant-type:token-exchange";
export const ACCESS_TOKEN_TYPE = "urn:ietf:params:oauth:token-type:access_token";

/** The exact audience of each connector's tokens. */
export function voiceConnectorAudiences(voiceOrigin: string): Record<VoiceConnectorKind, string> {
  const origin = new URL(voiceOrigin).origin;
  return {
    organization: `${origin}${VOICE_CONNECTOR_PATHS.organization}`,
    operator: `${origin}${VOICE_CONNECTOR_PATHS.operator}`,
  };
}

/** Which connector a verified token's `aud` names, or null for any other service. */
export function voiceConnectorForAudience(
  audience: string | string[] | undefined,
  voiceOrigin: string | undefined,
): VoiceConnectorKind | null {
  if (!voiceOrigin) return null;
  const only = Array.isArray(audience)
    ? audience.length === 1
      ? audience[0]
      : undefined
    : audience;
  const audiences = voiceConnectorAudiences(voiceOrigin);
  if (only === audiences.organization) return "organization";
  if (only === audiences.operator) return "operator";
  return null;
}
