import { readFileSync } from "node:fs";
import path from "node:path";

/**
 * The kit's copy of DevResponse Voice's token contract,
 * docs/contracts/voice/kit-token.json (version and fingerprint pinned by
 * tests/unit/voice-kit-token-spec.test.ts). Tests read the rules' numbers and
 * the JSON schemas from here, never from a restatement.
 */
export interface VoiceKitTokenSpec {
  version: number;
  audience: string;
  algorithm: string;
  max_lifetime_seconds: number;
  resource_path: string;
  connectors: { paths: Record<string, string>; scopes: string[] };
  endpoints: Record<string, { method: string; path: string; kit_scope?: string }>;
  permissions: Array<{ key: string; description: string }>;
  operator_permissions: string[];
  organization_statuses: string[];
  token_source: { sources: string[]; pattern: string };
  scope: { pattern: string };
  rules: string[];
  schemas: Record<string, Record<string, unknown>>;
}

export function loadVoiceKitTokenSpec(): VoiceKitTokenSpec {
  const file = path.resolve(__dirname, "../../docs/contracts/voice/kit-token.json");
  return JSON.parse(readFileSync(file, "utf8")) as VoiceKitTokenSpec;
}
