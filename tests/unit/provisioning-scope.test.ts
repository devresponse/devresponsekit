import { describe, expect, it } from "vitest";
import { API_SCOPE_CATALOG, isKnownScope, scopesAuthorize } from "@/lib/api-auth/scopes";
import { SUPERUSER_PERMISSIONS } from "@/lib/admin/permissions";
import {
  ORGANIZATION_PROVISION_SCOPE,
  platformScopesIn,
  solePlatformScope,
} from "@/lib/provisioning/scope";
import { PLATFORM_VOICE_LOOKUP_SCOPE } from "@/lib/voice/platform-scope";

/** The provisioning scope's shape (ADR-0005). */
describe("platform.organizations.provision", () => {
  it("is no catalog scope and no permission, so nothing can be issued it", () => {
    expect(API_SCOPE_CATALOG).not.toContain(ORGANIZATION_PROVISION_SCOPE);
    expect(isKnownScope(ORGANIZATION_PROVISION_SCOPE)).toBe(false);
    expect(SUPERUSER_PERMISSIONS).not.toContain(ORGANIZATION_PROVISION_SCOPE);
    expect(scopesAuthorize([ORGANIZATION_PROVISION_SCOPE], "admin.orgs.create")).toBe(false);
  });

  it("is matched only literally and alone", () => {
    expect(solePlatformScope([ORGANIZATION_PROVISION_SCOPE])).toBe(ORGANIZATION_PROVISION_SCOPE);
    for (const scopes of [
      null,
      [],
      ["*"],
      ["platform.*"],
      [ORGANIZATION_PROVISION_SCOPE, "admin.users.read"],
      [ORGANIZATION_PROVISION_SCOPE, PLATFORM_VOICE_LOOKUP_SCOPE],
    ]) {
      expect(solePlatformScope(scopes)).toBeNull();
    }
    expect(platformScopesIn(["*", ORGANIZATION_PROVISION_SCOPE])).toEqual([
      ORGANIZATION_PROVISION_SCOPE,
    ]);
    expect(platformScopesIn(null)).toEqual([]);
  });
});
