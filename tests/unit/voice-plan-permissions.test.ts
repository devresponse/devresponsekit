import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ANY_ADMIN_PERMISSION, SUPERUSER_PERMISSIONS } from "@/lib/admin/permissions";
import { API_SCOPE_CATALOG } from "@/lib/api-auth/scopes";
import { roleHeldPermissions } from "@/lib/auth-status";
import { BASELINE_ROLES } from "@/db/seeds/baseline-roles";
import { isPlanRole, planRoleKey } from "@/lib/plans/plan-role";
import { PROVISIONED_ROLES } from "@/lib/provisioning/roles";
import { VOICE_OPERATOR_PERMISSIONS, VOICE_PERMISSION_KEYS } from "@/lib/voice/permissions";
import {
  VOICE_PLAN_FEATURES,
  VOICE_PLAN_PERMISSION_CATALOG,
  VOICE_PLAN_PERMISSION_KEYS,
  dependsOnPlan,
} from "@/lib/voice/plan-permissions";

/** ADR-0006: the keys that depend on an organization's plan, and the roles that carry them. */
describe("the plan keys", () => {
  it("are the eight features of Voice's tiers, in its order", () => {
    // `PLAN_FEATURES` in devresponsevoice, packages/contracts/src/domains/billing-catalog.ts.
    expect(Object.keys(VOICE_PLAN_FEATURES)).toEqual([
      "texts",
      "email",
      "contacts",
      "webhooks",
      "outbound",
      "campaigns",
      "own_keys",
      "one_time_codes",
    ]);
  });

  it("are the only keys that depend on a plan", () => {
    expect(VOICE_PLAN_PERMISSION_KEYS.every(dependsOnPlan)).toBe(true);
    for (const key of [...ANY_ADMIN_PERMISSION, ...VOICE_PERMISSION_KEYS, "shell.view"]) {
      expect(dependsOnPlan(key), key).toBe(false);
    }
  });

  it("are every super admin's, open no console, and limit no credential", () => {
    for (const key of VOICE_PLAN_PERMISSION_KEYS) {
      expect(SUPERUSER_PERMISSIONS).toContain(key);
      expect(ANY_ADMIN_PERMISSION).not.toContain(key);
      expect(API_SCOPE_CATALOG).not.toContain(key);
    }
  });

  it("are seeded by migration 0006 with the catalog's descriptions", () => {
    const sql = readFileSync(
      path.resolve(__dirname, "../../src/db/migrations/0006-organization-plans.sql"),
      "utf8",
    );
    for (const { key, description } of VOICE_PLAN_PERMISSION_CATALOG) {
      expect(sql).toContain(`('${key}', '${description.replace(/'/g, "''")}')`);
    }
  });

  const messagesDir = path.resolve(__dirname, "../../src/messages");
  it.each(readdirSync(messagesDir).filter((f) => f.endsWith(".json")))(
    "%s describes each of them",
    (file) => {
      const messages = JSON.parse(readFileSync(path.join(messagesDir, file), "utf8")) as {
        administrator: { permissions: { catalog: { voice: { plan: Record<string, string> } } } };
      };
      expect(Object.keys(messages.administrator.permissions.catalog.voice.plan)).toEqual(
        Object.keys(VOICE_PLAN_FEATURES),
      );
    },
  );
});

describe("the roles that carry them", () => {
  it("give the Platform Administrator all of them", () => {
    const keys = BASELINE_ROLES.find(([key]) => key === "admin.platform")![2];
    expect(keys).toEqual(expect.arrayContaining([...VOICE_PLAN_PERMISSION_KEYS]));
  });

  it("give a new business's owner all of them, and nobody an operator key", () => {
    expect(PROVISIONED_ROLES.owner.permissions).toEqual(
      expect.arrayContaining([...VOICE_PLAN_PERMISSION_KEYS]),
    );
    for (const { permissions } of Object.values(PROVISIONED_ROLES)) {
      for (const key of VOICE_OPERATOR_PERMISSIONS) expect(permissions).not.toContain(key);
    }
  });

  it("give no provisioned role a key its organization's owner lacks", () => {
    const owner = new Set<string>(PROVISIONED_ROLES.owner.permissions);
    for (const { permissions } of Object.values(PROVISIONED_ROLES)) {
      expect(permissions.filter((key) => !owner.has(key))).toEqual([]);
    }
  });
});

describe("a plan role", () => {
  it("is a global role with the tier's key", () => {
    const key = planRoleKey({ key: "pro", version: 2 });
    expect(key).toBe("plan.pro.v2");
    expect(isPlanRole({ organization_id: null, key })).toBe(true);
  });

  it("is no organization's own role, whatever its key", () => {
    expect(isPlanRole({ organization_id: "o1", key: "plan.pro.v2" })).toBe(false);
    expect(isPlanRole({ organization_id: null, key: "planner" })).toBe(false);
  });
});

describe("roleHeldPermissions", () => {
  it("adds back what the plan holds back", () => {
    expect(
      roleHeldPermissions({ permissions: ["a"], withheldByPlan: ["voice.plan.texts"] }),
    ).toEqual(["a", "voice.plan.texts"]);
    expect(roleHeldPermissions({ permissions: ["a"] })).toEqual(["a"]);
  });
});
