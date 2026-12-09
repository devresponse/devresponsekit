import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as InvitationsModule from "@/lib/invitations.server";

/**
 * ADR-0003: a role carrying a Voice operator key is never granted when an
 * invitation is accepted, even one a super admin sent, since the role may have
 * gained the key after the invitation went out.
 */
const operatorRoles = vi.fn();
const globalSuperuser = vi.fn();
const conferredKeys = vi.fn();
const heldKeys = vi.fn();

vi.mock("@/lib/voice/operator-keys.server", () => ({
  rolesCarryingOperatorKeys: (...a: unknown[]) => operatorRoles(...a),
}));
vi.mock("@/lib/admin/access-scope.server", async (importActual) => ({
  ...(await importActual<object>()),
  userIsGlobalSuperuser: (...a: unknown[]) => globalSuperuser(...a),
}));
vi.mock("@/lib/admin/grantable-permissions.server", async (importActual) => ({
  ...(await importActual<object>()),
  permissionKeysForRoles: (...a: unknown[]) => conferredKeys(...a),
  permissionKeysHeldInOrg: (...a: unknown[]) => heldKeys(...a),
}));

let mod: typeof InvitationsModule;
beforeEach(async () => {
  for (const m of [operatorRoles, globalSuperuser, conferredKeys, heldKeys]) m.mockReset();
  mod = await import("@/lib/invitations.server");
});
afterEach(() => vi.resetModules());

const input = { invitedByAppUserId: "u-inviter", roleId: "r-1", organizationId: "o-1" };

describe("inviterMayConferRole", () => {
  it("refuses a role carrying an operator key, even from a super admin", async () => {
    operatorRoles.mockResolvedValue(["r-1"]);
    globalSuperuser.mockResolvedValue(true);
    expect(await mod.inviterMayConferRole(input)).toBe(false);
    expect(operatorRoles).toHaveBeenCalledWith(["r-1"]);
  });

  it("keeps the super admin fast path for any other role", async () => {
    operatorRoles.mockResolvedValue([]);
    globalSuperuser.mockResolvedValue(true);
    expect(await mod.inviterMayConferRole(input)).toBe(true);
  });

  it("keeps the subset rule for an org admin", async () => {
    operatorRoles.mockResolvedValue([]);
    globalSuperuser.mockResolvedValue(false);
    conferredKeys.mockResolvedValue(["voice.calls.read"]);
    heldKeys.mockResolvedValue(["voice.calls.read"]);
    expect(await mod.inviterMayConferRole(input)).toBe(true);
    heldKeys.mockResolvedValue([]);
    expect(await mod.inviterMayConferRole(input)).toBe(false);
  });
});
