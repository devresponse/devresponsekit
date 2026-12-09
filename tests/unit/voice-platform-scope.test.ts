import { describe, expect, it, vi } from "vitest";
import { API_SCOPE_CATALOG, isKnownScope, scopesAuthorize } from "@/lib/api-auth/scopes";
import { SUPERUSER_PERMISSIONS } from "@/lib/admin/permissions";
import {
  PLATFORM_VOICE_LOOKUP_SCOPE,
  carriesPlatformLookupScope,
  isPlatformLookupScopeSet,
} from "@/lib/voice/platform-scope";
import { loadVoiceKitTokenSpec } from "../helpers/voice-kit-token-spec";

vi.mock("server-only", () => ({}));
vi.mock("@/db/database", () => ({ db: {} }));

/**
 * The platform scope's shape (ADR-0003; token spec rule 10) and the pure parts
 * of the organization lookup (rules 11 and 12).
 */
const spec = loadVoiceKitTokenSpec();

describe("platform.voice.lookup", () => {
  it("is the spec's kit_scope for both lookups", () => {
    expect(spec.endpoints.organization?.kit_scope).toBe(PLATFORM_VOICE_LOOKUP_SCOPE);
    expect(spec.endpoints.user?.kit_scope).toBe(PLATFORM_VOICE_LOOKUP_SCOPE);
  });

  it("is no catalog scope and no permission, so nothing can be issued it", () => {
    expect(API_SCOPE_CATALOG).not.toContain(PLATFORM_VOICE_LOOKUP_SCOPE);
    expect(isKnownScope(PLATFORM_VOICE_LOOKUP_SCOPE)).toBe(false);
    expect(SUPERUSER_PERMISSIONS).not.toContain(PLATFORM_VOICE_LOOKUP_SCOPE);
  });

  it("is matched only as itself, alone", () => {
    expect(isPlatformLookupScopeSet([PLATFORM_VOICE_LOOKUP_SCOPE])).toBe(true);
    for (const scopes of [["*"], ["platform.*"], [], null, [PLATFORM_VOICE_LOOKUP_SCOPE, "x.y"]]) {
      expect(isPlatformLookupScopeSet(scopes)).toBe(false);
    }
    expect(carriesPlatformLookupScope([PLATFORM_VOICE_LOOKUP_SCOPE, "x.y"])).toBe(true);
    expect(carriesPlatformLookupScope(["*"])).toBe(false);
    // It opens no permission-checked route: the only key it authorizes is itself.
    expect(scopesAuthorize([PLATFORM_VOICE_LOOKUP_SCOPE], "admin.users.read")).toBe(false);
  });
});

describe("the organization lookup's pure rules", async () => {
  const lookup = await import("@/lib/voice/organization-lookup.server");

  it("maps the kit's statuses (rule 11)", () => {
    expect(lookup.voiceOrganizationStatus("active")).toBe("active");
    for (const s of ["pending", "suspended", "archived"]) {
      expect(lookup.voiceOrganizationStatus(s)).toBe("suspended");
    }
    expect(spec.organization_statuses).toEqual(["active", "suspended", "deleted"]);
  });

  it("files members into the three lists by permission (rule 12)", () => {
    expect(lookup.voiceRoles(["voice.credentials.manage"])).toEqual({
      owner: true,
      billingManager: false,
      callReader: false,
    });
    expect(lookup.voiceRoles(["admin.users.manage"]).owner).toBe(true);
    expect(lookup.voiceRoles(["admin.users.read"]).owner).toBe(false);
    expect(lookup.voiceRoles(["voice.billing.manage"]).billingManager).toBe(true);
    expect(lookup.voiceRoles(["voice.billing.read"]).billingManager).toBe(false);
    expect(lookup.voiceRoles(["voice.calls.read"]).callReader).toBe(true);
    expect(lookup.voiceRoles(["voice.calls.manage"]).callReader).toBe(true);
    expect(lookup.voiceRoles(SUPERUSER_PERMISSIONS)).toEqual({
      owner: true,
      billingManager: true,
      callReader: true,
    });
  });

  it("cuts a name to the spec's 200 characters without splitting a character", () => {
    expect(lookup.boundedName("a".repeat(200))).toHaveLength(200);
    const long = "😀".repeat(250);
    const cut = lookup.boundedName(long);
    expect(Array.from(cut)).toHaveLength(200);
    expect(cut).toBe("😀".repeat(200));
  });
});
