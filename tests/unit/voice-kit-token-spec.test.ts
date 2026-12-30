import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  VOICE_OPERATOR_PERMISSIONS,
  VOICE_PERMISSION_CATALOG,
  VOICE_PERMISSION_DESCRIPTION_MAX_LENGTH,
} from "@/lib/voice/permissions";
import { loadVoiceKitTokenSpec } from "../helpers/voice-kit-token-spec";

/**
 * The kit's copy of DevResponse Voice's token contract
 * (docs/contracts/voice/kit-token.json, Voice QUESTIONS.md Q175).
 *
 * The copy is taken from Voice unchanged, so its version and fingerprint are
 * pinned here and in docs/contracts/voice/README.md: a hand edit fails, and a
 * new version is a deliberate change of all three. The rest of the kit's Voice
 * tests read their rules and schemas from this same copy.
 */
const VOICE_KIT_TOKEN_SPEC = {
  version: 5,
  voiceCommit: "508944076c6b07dbb8a19896d5f6b7fe3b954b17",
  sha256: "ba7d6515d091a7a9e8515719c6999cb0d0f4ea8107bcfa0e0fe41357e3365817",
} as const;

const SPEC_DIR = path.resolve(__dirname, "../../docs/contracts/voice");

describe("the Voice token spec copy", () => {
  const spec = loadVoiceKitTokenSpec();

  it("is the version and file the README names", () => {
    const bytes = readFileSync(path.join(SPEC_DIR, "kit-token.json"));
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(VOICE_KIT_TOKEN_SPEC.sha256);
    expect(spec.version).toBe(VOICE_KIT_TOKEN_SPEC.version);
    const readme = readFileSync(path.join(SPEC_DIR, "README.md"), "utf8");
    expect(readme).toContain(`| Spec \`version\` | ${VOICE_KIT_TOKEN_SPEC.version} |`);
    expect(readme).toContain(VOICE_KIT_TOKEN_SPEC.voiceCommit);
    expect(readme).toContain(VOICE_KIT_TOKEN_SPEC.sha256);
  });

  it("lists the kit's eleven Voice keys, in order, with the same descriptions", () => {
    expect(VOICE_PERMISSION_CATALOG.map(({ key, description }) => ({ key, description }))).toEqual(
      spec.permissions,
    );
  });

  it("names the same two operator keys", () => {
    expect([...VOICE_OPERATOR_PERMISSIONS]).toEqual(spec.operator_permissions);
  });

  it("keeps every description within the catalog screen's limit", () => {
    for (const { key, description } of spec.permissions) {
      expect(description.length, key).toBeLessThanOrEqual(VOICE_PERMISSION_DESCRIPTION_MAX_LENGTH);
    }
  });
});
