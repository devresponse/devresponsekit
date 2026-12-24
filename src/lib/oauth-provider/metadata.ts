/**
 * The OAuth provider's discovery document (RFC 8414), from the plugin's own.
 *
 * The plugin advertises every endpoint it implements. This app closes several
 * (`AUTH_DISABLED_PATHS`), and a client told about one would call it and fail,
 * so they are left out, together with the options only they or a confidential
 * client use. The plugin lists no `none` for revocation although it serves
 * public clients there, and every client of this provider is public.
 */
const LEFT_OUT = [
  "registration_endpoint",
  "introspection_endpoint",
  "introspection_endpoint_auth_methods_supported",
  "introspection_endpoint_auth_signing_alg_values_supported",
  "backchannel_logout_supported",
  "backchannel_logout_session_supported",
] as const;

export function publishedProviderMetadata(
  vendor: Record<string, unknown>,
): Record<string, unknown> {
  const published = { ...vendor };
  for (const field of LEFT_OUT) delete published[field];
  if ("revocation_endpoint" in published) {
    published.revocation_endpoint_auth_methods_supported = ["none"];
  }
  return published;
}
