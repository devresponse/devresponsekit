import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as AuthStatusModule from "@/lib/auth-status";
import type * as JwtHandoffModule from "@/lib/jwt-handoff.server";
import type * as SsoServerModule from "@/lib/sso.server";
import { ssoSessionTokenPrefix } from "@/lib/session-lifetime";

/**
 * Unit tests for `sso.server.ts > createSsoHandoffRedirect` and
 * `consumeSsoHandoffNonce`. The DB layer and JWT signer are mocked so
 * we can assert: missing context → throws `sso_denied:*`, application
 * not in user's org → throws, success → returns a URL with the token
 * appended to `/api/sso/consume` on the target origin, and nonce
 * consumption is atomic (one update per call).
 */

const accessGetter = vi.fn();
const signMock = vi.fn();

const enterpriseTakeFirst = vi.fn();
const nonceInsertExecute = vi.fn().mockResolvedValue(undefined);
const nonceInsertValues = vi.fn();
const nonceDeleteExecute = vi.fn().mockResolvedValue(undefined);
const nonceUpdateExecute = vi.fn();
const nonceUpdateWhere = vi.fn();
const nonceSelectTakeFirst = vi.fn();
const nonceSelectWhere = vi.fn();
/** F-82: the in-flight expiry's `set` and plain `execute`, and the session sweep. */
const nonceUpdateSet = vi.fn();
const nonceExpireExecute = vi.fn().mockResolvedValue(undefined);
const sessionDeleteMany = vi.fn();

vi.mock("@/lib/auth", () => ({
  auth: {
    $context: Promise.resolve({
      adapter: { deleteMany: (...args: unknown[]) => sessionDeleteMany(...args) },
    }),
  },
}));

vi.mock("@/lib/auth-status", async () => {
  const actual = await vi.importActual<typeof AuthStatusModule>("@/lib/auth-status");
  return {
    ...actual,
    getUserAccessContext: (id: string) => accessGetter(id),
  };
});
vi.mock("@/lib/jwt-handoff.server", async () => {
  const actual = await vi.importActual<typeof JwtHandoffModule>("@/lib/jwt-handoff.server");
  return {
    ...actual,
    signSsoHandoff: (...args: unknown[]) => signMock(...args),
  };
});

vi.mock("@/db/database", () => ({
  db: {
    selectFrom: (table: string) => {
      if (table === "app_enterprise_applications") {
        // Single call site: createSsoHandoffRedirect looks the target
        // app up once and passes it to loadSsoAccessContext.
        return {
          selectAll: () => ({
            where: () => ({
              where: () => ({
                executeTakeFirst: enterpriseTakeFirst,
              }),
            }),
          }),
        };
      }
      if (table === "app_sso_handoff_nonces") {
        // F-85: a missed burn reads the row back to say why it missed.
        const chain = {
          select: () => chain,
          where: (...args: unknown[]) => {
            nonceSelectWhere(...args);
            return chain;
          },
          executeTakeFirst: nonceSelectTakeFirst,
        };
        return chain;
      }
      // Review #60: the handoff no longer queries roles — any other table
      // read from here is a regression.
      throw new Error(`unexpected selectFrom(${table})`);
    },
    insertInto: () => ({
      values: (row: unknown) => {
        nonceInsertValues(row);
        return { execute: nonceInsertExecute };
      },
    }),
    deleteFrom: () => ({ where: () => ({ execute: nonceDeleteExecute }) }),
    updateTable: () => ({
      set: (values: unknown) => {
        nonceUpdateSet(values);
        // Record every `where(lhs, op, rhs)` so the test can pin the burn
        // predicate (jti + target_application_id + consumed_at + expires_at).
        const chain = {
          where: (...args: unknown[]) => {
            nonceUpdateWhere(...args);
            return chain;
          },
          returning: () => ({ executeTakeFirst: nonceUpdateExecute }),
          execute: nonceExpireExecute,
        };
        return chain;
      },
    }),
  },
}));

let mod: typeof SsoServerModule;

const ACTIVE_ACCESS_FULL = {
  appUserId: "u-1",
  primaryEmail: "u@x.com",
  status: "active" as const,
  organizationId: "o-1",
  membershipStatus: "active" as const,
  preferredLocale: "en",
  permissions: ["shell.view"],
};

beforeEach(async () => {
  accessGetter.mockReset();
  signMock.mockReset();
  enterpriseTakeFirst.mockReset();
  nonceInsertExecute.mockClear();
  nonceInsertValues.mockClear();
  nonceDeleteExecute.mockClear();
  nonceUpdateExecute.mockReset();
  nonceUpdateWhere.mockReset();
  nonceSelectTakeFirst.mockReset();
  nonceSelectWhere.mockReset();
  nonceUpdateSet.mockReset();
  nonceExpireExecute.mockClear();
  sessionDeleteMany.mockReset();
  mod = await import("@/lib/sso.server");
});
afterEach(() => vi.resetModules());

describe("createSsoHandoffRedirect", () => {
  it("throws sso_denied:pending_approval when user is not allowed", async () => {
    enterpriseTakeFirst.mockResolvedValue({
      id: "portal",
      origin: "https://portal.x.com",
      sso_audience: "devresponse-app:portal",
      organization_id: null,
      status: "available",
    });
    accessGetter.mockResolvedValue({
      ...ACTIVE_ACCESS_FULL,
      status: "pending_approval",
      membershipStatus: "pending_approval",
    });
    await expect(
      mod.createSsoHandoffRedirect({
        applicationId: "portal",
        betterAuthUserId: "ba-1",
      }),
    ).rejects.toThrow(/sso_denied:pending_approval/);
  });

  it("throws sso_denied:application_unavailable when target app is not found", async () => {
    accessGetter.mockResolvedValue(ACTIVE_ACCESS_FULL);
    enterpriseTakeFirst.mockResolvedValue(undefined);
    await expect(
      mod.createSsoHandoffRedirect({
        applicationId: "portal",
        betterAuthUserId: "ba-1",
      }),
    ).rejects.toThrow(/application_unavailable/);
  });

  it("puts the page the launch named into the token", async () => {
    accessGetter.mockResolvedValue(ACTIVE_ACCESS_FULL);
    enterpriseTakeFirst.mockResolvedValue({
      id: "portal",
      origin: "https://portal.x.com",
      sso_audience: "devresponse-app:portal",
      organization_id: null,
      status: "available",
    });
    signMock.mockResolvedValue("signed-token");
    await mod.createSsoHandoffRedirect({
      applicationId: "portal",
      betterAuthUserId: "ba-1",
      returnTo: "/offers",
    });
    const [signInput] = signMock.mock.calls[0] as [{ claims: Record<string, unknown> }];
    expect(signInput.claims.returnTo).toBe("/offers");
  });

  it("throws when the application belongs to a different organization", async () => {
    accessGetter.mockResolvedValue(ACTIVE_ACCESS_FULL);
    enterpriseTakeFirst.mockResolvedValue({
      id: "portal",
      origin: "https://portal.x.com",
      sso_audience: "devresponse-app:portal",
      organization_id: "different-org",
      status: "available",
    });
    await expect(
      mod.createSsoHandoffRedirect({
        applicationId: "portal",
        betterAuthUserId: "ba-1",
      }),
    ).rejects.toThrow(/application_not_in_organization/);
  });

  it("returns the consume URL with the signed token on success", async () => {
    accessGetter.mockResolvedValue(ACTIVE_ACCESS_FULL);
    enterpriseTakeFirst.mockResolvedValue({
      id: "portal",
      origin: "https://portal.x.com",
      sso_audience: "devresponse-app:portal",
      organization_id: null,
      status: "available",
    });
    signMock.mockResolvedValue("signed-token");

    const url = await mod.createSsoHandoffRedirect({
      applicationId: "portal",
      betterAuthUserId: "ba-1",
    });

    expect(url.toString()).toBe("https://portal.x.com/api/sso/consume?token=signed-token");
    expect(nonceInsertExecute).toHaveBeenCalledTimes(1);
    expect(signMock).toHaveBeenCalledWith(
      expect.objectContaining({
        audience: "devresponse-app:portal",
        ttlSeconds: expect.any(Number),
        claims: expect.objectContaining({ targetApplicationId: "portal" }),
      }),
    );
    // Review #60: the URL-borne token carries ONLY what a consumer needs.
    const [signInput] = signMock.mock.calls[0] as [{ claims: Record<string, unknown> }];
    expect(signInput.claims).toEqual({
      email: "u@x.com",
      targetApplicationId: "portal",
      locale: "en",
    });
    expect(signInput.claims).not.toHaveProperty("roles");
    expect(signInput.claims).not.toHaveProperty("organizationId");
    expect(signInput.claims).not.toHaveProperty("appUserId");
  });
});

/**
 * Review #209: the handoff TTL is read from the VALIDATED env schema, not
 * raw `process.env`. The old `Number(process.env.SSO_HANDOFF_TTL_SECONDS ?? 60)`
 * accepted anything: a typo'd value became `NaN`, `clampSsoHandoffTtl(NaN)`
 * returned `NaN` (Math.min/Math.max propagate it), and the nonce row was
 * written with `expires_at: Invalid Date` — a handoff that can never be
 * consumed, discovered only in production. The schema rejects the same value
 * at the boundary instead.
 */
describe("createSsoHandoffRedirect — TTL source (review #209)", () => {
  const original = process.env.SSO_HANDOFF_TTL_SECONDS;
  afterEach(() => {
    if (original === undefined) delete process.env.SSO_HANDOFF_TTL_SECONDS;
    else process.env.SSO_HANDOFF_TTL_SECONDS = original;
  });

  async function launch() {
    accessGetter.mockResolvedValue(ACTIVE_ACCESS_FULL);
    enterpriseTakeFirst.mockResolvedValue({
      id: "portal",
      origin: "https://portal.x.com",
      sso_audience: "devresponse-app:portal",
      organization_id: null,
      status: "available",
    });
    signMock.mockResolvedValue("signed-token");
    vi.resetModules();
    const fresh = await import("@/lib/sso.server");
    return fresh.createSsoHandoffRedirect({ applicationId: "portal", betterAuthUserId: "ba-1" });
  }

  it("uses the configured TTL for the nonce row and the signed token", async () => {
    process.env.SSO_HANDOFF_TTL_SECONDS = "30";
    const before = Date.now();
    await launch();
    const [row] = nonceInsertValues.mock.calls[0] as [{ expires_at: Date }];
    expect(Number.isNaN(row.expires_at.getTime())).toBe(false);
    const ttlMs = row.expires_at.getTime() - before;
    // `before` is sampled ahead of the module re-import, so allow slack for
    // it; the point is that the row expires ~30s out (the configured TTL) and
    // not at the 60s default, nor at an Invalid Date.
    expect(ttlMs).toBeGreaterThan(25_000);
    expect(ttlMs).toBeLessThan(40_000);
    expect(signMock).toHaveBeenCalledWith(expect.objectContaining({ ttlSeconds: 30 }));
  });

  it("refuses a non-numeric TTL at the env boundary instead of writing an Invalid Date", async () => {
    process.env.SSO_HANDOFF_TTL_SECONDS = "not-a-number";
    await expect(launch()).rejects.toThrow(/Invalid server environment variables/);
    expect(nonceInsertValues).not.toHaveBeenCalled();
  });
});

describe("consumeSsoHandoffNonce", () => {
  it("returns consumed exactly once per token (atomic update), reading nothing back", async () => {
    nonceUpdateExecute.mockResolvedValueOnce({ jti: "j1" });
    expect(await mod.consumeSsoHandoffNonce("j1", "portal")).toBe("consumed");
    expect(nonceSelectTakeFirst).not.toHaveBeenCalled();

    nonceUpdateExecute.mockResolvedValueOnce(undefined);
    nonceSelectTakeFirst.mockResolvedValueOnce({ consumed_at: new Date() });
    expect(await mod.consumeSsoHandoffNonce("j1", "portal")).toBe("replayed");
  });

  // F-85: the one UPDATE misses for a spent nonce and an expired one alike,
  // and both used to be reported as a replay.
  it.each([
    ["replayed", "a consumed row", { consumed_at: new Date() }],
    ["expired", "an unconsumed row (only expires_at can have missed)", { consumed_at: null }],
    ["unknown", "no row for this application", undefined],
  ] as const)("a missed burn reports %s for %s", async (expected, _label, row) => {
    nonceUpdateExecute.mockResolvedValueOnce(undefined);
    nonceSelectTakeFirst.mockResolvedValueOnce(row);
    expect(await mod.consumeSsoHandoffNonce("j1", "portal")).toBe(expected);
    // Read back by the same key the burn used, so another app's row is unknown.
    expect(nonceSelectWhere).toHaveBeenCalledWith("jti", "=", "j1");
    expect(nonceSelectWhere).toHaveBeenCalledWith("target_application_id", "=", "portal");
  });

  it("predicates the burn on target_application_id as well as jti (review #15)", async () => {
    nonceUpdateExecute.mockResolvedValueOnce(undefined);
    await mod.consumeSsoHandoffNonce("j1", "portal");
    expect(nonceUpdateWhere).toHaveBeenCalledWith("jti", "=", "j1");
    expect(nonceUpdateWhere).toHaveBeenCalledWith("target_application_id", "=", "portal");
    expect(nonceUpdateWhere).toHaveBeenCalledWith("consumed_at", "is", null);
    expect(nonceUpdateWhere).toHaveBeenCalledWith("expires_at", ">", expect.any(Date));
  });
});

/**
 * F-82 — disabling or deleting an app ends its handoffs: the ones in flight
 * are expired, then every session a handoff opened for it is deleted by its
 * token prefix. The Postgres run (tests/db/enterprise-app-handoff-sessions.db.test.ts)
 * shows the prefix match leaving sibling apps alone.
 */
describe("endSsoHandoffsOfApplication (F-82)", () => {
  it("expires the app's unburned nonces, then deletes its handoff sessions by token prefix", async () => {
    sessionDeleteMany.mockResolvedValue(4);

    expect(await mod.endSsoHandoffsOfApplication("acme.crm")).toBe(4);

    expect(nonceUpdateSet).toHaveBeenCalledWith({ expires_at: expect.any(Date) });
    expect(nonceUpdateWhere).toHaveBeenCalledWith("target_application_id", "=", "acme.crm");
    expect(nonceUpdateWhere).toHaveBeenCalledWith("consumed_at", "is", null);
    expect(nonceUpdateWhere).toHaveBeenCalledWith("expires_at", ">", expect.any(Date));
    expect(nonceExpireExecute).toHaveBeenCalledTimes(1);
    expect(sessionDeleteMany).toHaveBeenCalledWith({
      model: "session",
      where: [
        {
          field: "token",
          operator: "starts_with",
          value: ssoSessionTokenPrefix("acme.crm"),
        },
      ],
    });
    // The nonces go first, so a handoff in flight cannot open a session after the sweep.
    expect(nonceExpireExecute.mock.invocationCallOrder[0]!).toBeLessThan(
      sessionDeleteMany.mock.invocationCallOrder[0]!,
    );
  });

  it("reaches no write for an empty application id", async () => {
    expect(await mod.endSsoHandoffsOfApplication("")).toBe(0);
    expect(nonceExpireExecute).not.toHaveBeenCalled();
    expect(sessionDeleteMany).not.toHaveBeenCalled();
  });

  it("propagates a failed sweep, so the admin route reports it and the operator retries", async () => {
    sessionDeleteMany.mockRejectedValue(new Error("db down"));
    await expect(mod.endSsoHandoffsOfApplication("portal")).rejects.toThrow("db down");
  });
});
