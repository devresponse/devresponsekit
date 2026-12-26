import { describe, expect, it } from "vitest";
import {
  VOICE_CONNECTOR_PATHS,
  voiceConnectorAudiences,
  voiceConnectorForAudience,
} from "@/lib/voice/connector";
import { loadVoiceKitTokenSpec } from "../helpers/voice-kit-token-spec";

const ORIGIN = "https://api.voice.example.com";

describe("Voice's connectors", () => {
  it("are at the spec's paths", () => {
    expect(VOICE_CONNECTOR_PATHS).toEqual(loadVoiceKitTokenSpec().connectors.paths);
  });

  it("are told apart by the exact audience", () => {
    const { organization, operator } = voiceConnectorAudiences(`${ORIGIN}/`);
    expect(voiceConnectorForAudience(organization, ORIGIN)).toBe("organization");
    expect(voiceConnectorForAudience([operator], ORIGIN)).toBe("operator");
    for (const other of [
      undefined,
      [],
      [organization, operator],
      `${organization}/`,
      `${ORIGIN}/v1`,
      "https://evil.example/mcp/voice",
    ]) {
      expect(voiceConnectorForAudience(other, ORIGIN)).toBeNull();
    }
    expect(voiceConnectorForAudience(organization, undefined)).toBeNull();
  });
});
