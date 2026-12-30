import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Kysely } from "kysely";
import type { AppDatabase } from "@/db/schema/app-schema";
import {
  ANY_ADMIN_PERMISSION,
  SUPERUSER_PERMISSIONS,
  canAccessAdminConsole,
} from "@/lib/admin/permissions";
import { API_SCOPE_CATALOG, ungrantableScopes } from "@/lib/api-auth/scopes";
import { BASELINE_ROLES } from "@/db/seeds/baseline-roles";
import { PROVISIONED_ROLES } from "@/lib/provisioning/roles";
import {
  VOICE_MEMBER_PERMISSION_KEYS,
  VOICE_OPERATOR_PERMISSIONS,
  VOICE_PERMISSION_CATALOG,
  VOICE_PERMISSION_DESCRIPTION_MAX_LENGTH,
  VOICE_PERMISSION_KEYS,
  VOICE_PRODUCT_PERMISSIONS,
  isVoiceOperatorPermission,
  isVoicePermission,
} from "@/lib/voice/permissions";
import type * as EnvModule from "@/lib/env";
import type * as OperatorKeysModule from "@/lib/voice/operator-keys.server";

/**
 * ADR-0003: the eleven Voice keys in the kit's catalog, and the rules that keep
 * the two operator keys with the people a super admin names.
 */

const voiceEnv = vi.hoisted(() => ({ operatorOrgId: undefined as string | undefined }));
vi.mock("@/lib/env", async () => {
  const actual = await vi.importActual<typeof EnvModule>("@/lib/env");
  return {
    ...actual,
    getServerEnv: () => ({
      ...actual.getServerEnv(),
      VOICE_OPERATOR_ORG_ID: voiceEnv.operatorOrgId,
    }),
  };
});

describe("the Voice catalog", () => {
  it("has eleven keys: two operator keys, one for a product's server, eight for members", () => {
    expect(VOICE_PERMISSION_KEYS).toHaveLength(11);
    expect(VOICE_PRODUCT_PERMISSIONS).toEqual(["voice.enrolments.manage"]);
    expect(VOICE_MEMBER_PERMISSION_KEYS).toHaveLength(8);
    expect(VOICE_PERMISSION_KEYS.every(isVoicePermission)).toBe(true);
    expect(VOICE_PERMISSION_KEYS.filter(isVoiceOperatorPermission)).toEqual(
      VOICE_OPERATOR_PERMISSIONS,
    );
    expect(isVoicePermission("voice.*")).toBe(false);
  });

  it("stays out of the administrator catalog, so no Voice key opens the console", () => {
    for (const key of VOICE_PERMISSION_KEYS) expect(ANY_ADMIN_PERMISSION).not.toContain(key);
    expect(canAccessAdminConsole(["shell.view", ...VOICE_PERMISSION_KEYS])).toBe(false);
  });

  it("is in every super admin's set and in the credential scope catalog", () => {
    for (const key of VOICE_PERMISSION_KEYS) {
      expect(SUPERUSER_PERMISSIONS).toContain(key);
      expect(API_SCOPE_CATALOG).toContain(key);
    }
  });

  it("lets a credential carry a Voice key only when its creator holds it", () => {
    expect(ungrantableScopes(["voice.calls.read"], ["voice.calls.read"])).toEqual([]);
    expect(ungrantableScopes(["voice.calls.read"], ["voice.calls.manage"])).toEqual([
      "voice.calls.manage",
    ]);
    // `voice.*` covers the operator keys too, so it needs all eleven.
    expect(ungrantableScopes(VOICE_MEMBER_PERMISSION_KEYS, ["voice.*"])).toEqual(["voice.*"]);
    expect(ungrantableScopes(VOICE_PERMISSION_KEYS, ["voice.*"])).toEqual([]);
  });

  it("is seeded by a core migration with the catalog's descriptions", () => {
    const sql = ["0003-voice-permissions.sql", "0007-voice-enrolments-permission.sql"]
      .map((file) => readFileSync(path.resolve(__dirname, "../../src/db/migrations", file), "utf8"))
      .join("\n");
    for (const { key, description } of VOICE_PERMISSION_CATALOG) {
      expect(sql).toContain(`('${key}', '${description.replace(/'/g, "''")}')`);
    }
  });
});

describe("the seeds", () => {
  const platformAdmin = BASELINE_ROLES.find(([key]) => key === "admin.platform")!;

  it("give the Platform Administrator role the eight member keys", () => {
    for (const key of VOICE_MEMBER_PERMISSION_KEYS) expect(platformAdmin[2]).toContain(key);
  });

  it("give no role either operator key, or the key for a product's server", () => {
    const roles = [
      ...BASELINE_ROLES.map(([, , keys]) => keys),
      ...Object.values(PROVISIONED_ROLES).map((role) => role.permissions),
    ];
    for (const keys of roles) {
      expect(keys.filter(isVoiceOperatorPermission)).toEqual([]);
      for (const key of VOICE_PRODUCT_PERMISSIONS) expect(keys).not.toContain(key);
    }
    const devInit = readFileSync(path.resolve(__dirname, "../../src/db/seeds/dev-init.ts"), "utf8");
    expect(devInit).not.toMatch(/VOICE_PERMISSION_KEYS|voice\.ops\./);
  });
});

describe("translations", () => {
  const messagesDir = path.resolve(__dirname, "../../src/messages");
  const locales = readdirSync(messagesDir).filter((f) => f.endsWith(".json"));

  it.each(locales)("%s describes every Voice key within the limit", (file) => {
    const messages = JSON.parse(readFileSync(path.join(messagesDir, file), "utf8")) as {
      administrator: { permissions: { catalog: Record<string, unknown> } };
    };
    const catalog = messages.administrator.permissions.catalog;
    for (const { key, description } of VOICE_PERMISSION_CATALOG) {
      const text = key
        .split(".")
        .reduce<unknown>((node, part) => (node as Record<string, unknown>)?.[part], catalog);
      expect(typeof text, `${file} ${key}`).toBe("string");
      expect((text as string).length, `${file} ${key}`).toBeLessThanOrEqual(
        VOICE_PERMISSION_DESCRIPTION_MAX_LENGTH,
      );
      // A description that names the other key of a two-key write names it
      // in every language (Voice QUESTIONS.md Q210).
      for (const other of VOICE_PERMISSION_KEYS) {
        if (description.includes(other)) expect(text, `${file} ${key}`).toContain(other);
      }
    }
  });
});

describe("the operator-key rules", () => {
  const OPERATOR_ORG = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
  const CUSTOMER_ORG = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  let bundled: unknown;
  let roleKeyRows: Array<{ role_id: string; key: string }>;
  let mod: typeof OperatorKeysModule;

  /** A Kysely stand-in: `app_group_roles` answers `bundled`, the role query `roleKeyRows`. */
  const executor = {
    selectFrom: () => {
      const chain: Record<string, unknown> = new Proxy(
        {},
        {
          get(_t, prop) {
            if (prop === "executeTakeFirst") return async () => bundled;
            if (prop === "execute") return async () => roleKeyRows;
            return () => chain;
          },
        },
      );
      return chain;
    },
  } as unknown as Kysely<AppDatabase>;

  beforeEach(async () => {
    voiceEnv.operatorOrgId = OPERATOR_ORG;
    bundled = undefined;
    roleKeyRows = [];
    mod = await import("@/lib/voice/operator-keys.server");
  });
  afterEach(() => {
    voiceEnv.operatorOrgId = undefined;
    vi.resetModules();
  });

  const role = (organization_id: string | null) => ({ id: "r1", organization_id });

  it("say nothing about a change with no operator key", async () => {
    voiceEnv.operatorOrgId = undefined;
    expect(
      await mod.operatorKeyRoleProblem(role(CUSTOMER_ORG), ["voice.calls.read"], executor),
    ).toBe(null);
  });

  it("allow an operator key on an unbundled role of the operator organization", async () => {
    expect(await mod.operatorKeyRoleProblem(role(OPERATOR_ORG), ["voice.ops.read"], executor)).toBe(
      null,
    );
  });

  it("refuse one anywhere else, on a bundled role, or with no operator organization", async () => {
    expect(await mod.operatorKeyRoleProblem(role(CUSTOMER_ORG), ["voice.ops.read"], executor)).toBe(
      "voice_operator_key_outside_operator_org",
    );
    expect(await mod.operatorKeyRoleProblem(role(null), ["voice.ops.manage"], executor)).toBe(
      "voice_operator_key_outside_operator_org",
    );
    bundled = { group_id: "g1" };
    expect(
      await mod.operatorKeyRoleProblem(role(OPERATOR_ORG), ["voice.ops.manage"], executor),
    ).toBe("voice_operator_key_on_group_role");
    voiceEnv.operatorOrgId = undefined;
    expect(
      await mod.operatorKeyRoleProblem(role(OPERATOR_ORG), ["voice.ops.manage"], executor),
    ).toBe("voice_operator_org_not_configured");
  });

  it("find the roles that carry an operator key", async () => {
    expect(await mod.rolesCarryingOperatorKeys([], executor)).toEqual([]);
    roleKeyRows = [
      { role_id: "r1", key: "voice.ops.read" },
      { role_id: "r1", key: "voice.ops.manage" },
      { role_id: "r2", key: "voice.calls.read" },
    ];
    expect(await mod.rolesCarryingOperatorKeys(["r1", "r2"], executor)).toEqual(["r1"]);
  });
});

describe("conferrablePermissions (AUTHZ-3)", () => {
  it("never lets anyone but a super admin at a browser confer an operator key", async () => {
    const { conferrablePermissions } = await import("@/lib/admin/grantable-permissions.server");
    const held = ["admin.roles.update", ...VOICE_PERMISSION_KEYS];
    const ordinary = VOICE_PERMISSION_KEYS.filter((key) => !isVoiceOperatorPermission(key));
    expect(conferrablePermissions(held, null)).toEqual(["admin.roles.update", ...ordinary]);
    expect(conferrablePermissions(held, ["voice.*"])).toEqual(ordinary);
  });
});
