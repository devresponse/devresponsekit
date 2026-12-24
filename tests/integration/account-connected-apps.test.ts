import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import type * as EnvModule from "@/lib/env";

/**
 * The routes of ADR-0004: `POST /api/account/connected-apps` (the decision),
 * `DELETE /api/account/connected-apps/[id]` and the discovery document.
 *
 * The guard, the provider and the approval store are mocked; the same routes
 * run for real against Postgres in tests/db/oauth-provider.db.test.ts. Pinned
 * here is each route's own contract: dark while off, a browser session only,
 * rate-limited, and what it answers and audits for each outcome.
 */
const requireAccountUser = vi.fn();
vi.mock("@/lib/account/guard.server", () => ({
  requireAccountUser: (...a: unknown[]) => requireAccountUser(...a),
}));
const auditEvent = vi.fn();
vi.mock("@/lib/audit.server", () => ({ auditEvent: (...a: unknown[]) => auditEvent(...a) }));
const oauth2Consent = vi.fn();
vi.mock("@/lib/auth", () => ({
  auth: {
    api: {
      oauth2Consent: (...a: unknown[]) => oauth2Consent(...a),
      getOAuthServerConfig: async () => ({ issuer: "i", registration_endpoint: "r" }),
    },
  },
}));
const disconnectApp = vi.fn();
vi.mock("@/lib/oauth-provider/connected-apps.server", () => ({
  disconnectApp: (...a: unknown[]) => disconnectApp(...a),
}));
const provider = { on: true };
vi.mock("@/lib/env", async (importOriginal) => {
  const actual = await importOriginal<typeof EnvModule>();
  return {
    ...actual,
    getServerEnv: () => ({ ...actual.getServerEnv(), OAUTH_PROVIDER_ENABLED: provider.on }),
  };
});

const ACTOR = { betterAuthUserId: "ba-self", appUserId: "app-self", callerKind: "session" };
const QUERY =
  "client_id=https%3A%2F%2Fclaude.ai%2Fc.json&resource=https%3A%2F%2Fnotes.example.com%2Fmcp&scope=notes.write+offline_access&sig=s";
const DETAILS = {
  clientId: "https://claude.ai/c.json",
  resources: ["https://notes.example.com/mcp"],
  scopes: ["notes.write", "offline_access"],
};

async function decide(body: unknown): Promise<Response> {
  const { POST } = await import("@/app/api/account/connected-apps/route");
  return POST(
    new NextRequest("http://test.local/api/account/connected-apps", {
      method: "POST",
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  );
}
async function disconnect(id = "consent-1"): Promise<Response> {
  const { DELETE } = await import("@/app/api/account/connected-apps/[id]/route");
  return DELETE(
    new NextRequest(`http://test.local/api/account/connected-apps/${id}`, { method: "DELETE" }),
    { params: Promise.resolve({ id }) },
  );
}
const decision = { accept: true, query: QUERY };
const calls: [string, () => Promise<Response>][] = [
  ["POST", () => decide(decision)],
  ["DELETE", () => disconnect()],
];

beforeEach(() => {
  provider.on = true;
  requireAccountUser.mockReset().mockResolvedValue({ ok: true, actor: ACTOR });
  auditEvent.mockReset();
  oauth2Consent.mockReset().mockResolvedValue({ url: "https://claude.ai/callback?code=c" });
  disconnectApp.mockReset().mockResolvedValue({ clientId: DETAILS.clientId });
});
// A fresh copy of the in-process rate limiter for each case.
afterEach(() => vi.resetModules());

describe.each(calls)("%s", (_method, send) => {
  const nothingHappened = () => {
    expect(oauth2Consent).not.toHaveBeenCalled();
    expect(disconnectApp).not.toHaveBeenCalled();
  };

  it("is 404 while the provider is off, before anything is looked up", async () => {
    provider.on = false;
    expect((await send()).status).toBe(404);
    expect(requireAccountUser).not.toHaveBeenCalled();
    nothingHappened();
  });

  it("returns the guard's refusal", async () => {
    requireAccountUser.mockResolvedValue({
      ok: false,
      response: Response.json({ error: "unauthenticated" }, { status: 401 }),
    });
    expect((await send()).status).toBe(401);
    nothingHappened();
  });

  it("refuses an API key or token, whatever its scopes", async () => {
    requireAccountUser.mockResolvedValue({
      ok: true,
      actor: { ...ACTOR, callerKind: "api_key" },
    });
    expect((await send()).status).toBe(403);
    nothingHappened();
  });

  it("never opts in to an impersonated session (IMP-1)", async () => {
    await send();
    const options = requireAccountUser.mock.calls[0]![2] as { allowImpersonation?: boolean };
    expect(options?.allowImpersonation).toBeFalsy();
  });

  it("is rate-limited per person", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 40; i++) statuses.push((await send()).status);
    expect(statuses).toContain(429);
    expect(statuses[0]).toBe(200);
  });
});

describe("POST /api/account/connected-apps", () => {
  it("records an approval and answers where to go next", async () => {
    const res = await decide(decision);
    expect(await res.json()).toEqual({ url: "https://claude.ai/callback?code=c" });
    expect(res.headers.get("cache-control")).toBe("no-store");
    const sent = oauth2Consent.mock.calls[0]![0] as Record<string, unknown>;
    expect(sent.body).toEqual({ accept: true, oauth_query: QUERY });
    // `request` would make Better Auth treat it as a browser call (F-06).
    expect(sent).not.toHaveProperty("request");
    expect(auditEvent).toHaveBeenCalledTimes(1);
    expect(auditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: "connected_app.approved",
        outcome: "success",
        actorBetterAuthUserId: "ba-self",
        appUserId: "app-self",
        metadata: DETAILS,
      }),
    );
    // The one-time code never reaches the audit log.
    expect(JSON.stringify(auditEvent.mock.calls[0]![0].metadata)).not.toContain("code=");
  });

  it("records a refusal as declined", async () => {
    oauth2Consent.mockResolvedValue({ url: "https://claude.ai/callback?error=access_denied" });
    expect((await decide({ ...decision, accept: false })).status).toBe(200);
    expect(auditEvent).toHaveBeenCalledWith(
      expect.objectContaining({ eventType: "connected_app.declined", outcome: "denied" }),
    );
  });

  it("claims no approval when the provider answers without a code", async () => {
    oauth2Consent.mockResolvedValue({ url: "/connect?client_id=x" });
    expect((await decide(decision)).status).toBe(200);
    expect(auditEvent).not.toHaveBeenCalled();
  });

  it.each(["not json", {}, { accept: "yes", query: QUERY }, { ...decision, extra: 1 }])(
    "is 400 for a bad body (%j)",
    async (body) => {
      expect((await decide(body)).status).toBe(400);
      expect(oauth2Consent).not.toHaveBeenCalled();
    },
  );

  it("says the request expired when the provider refuses it, and 500s on a fault", async () => {
    const { APIError } = await import("better-auth/api");
    oauth2Consent.mockRejectedValue(new APIError("BAD_REQUEST", { error: "invalid_signature" }));
    const refused = await decide(decision);
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({ error: "approval_expired" });

    oauth2Consent.mockRejectedValue(new Error("db down"));
    expect((await decide(decision)).status).toBe(500);
    expect(auditEvent).not.toHaveBeenCalled();
  });
});

describe("DELETE /api/account/connected-apps/[id]", () => {
  it("disconnects the caller's own app and audits it", async () => {
    expect((await disconnect()).status).toBe(200);
    expect(disconnectApp).toHaveBeenCalledWith("ba-self", "consent-1");
    expect(auditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: "connected_app.revoked",
        metadata: { clientId: DETAILS.clientId, reason: "self_revoked" },
      }),
    );
  });

  it("is 404, unaudited, for one that is not theirs or already gone", async () => {
    disconnectApp.mockResolvedValue(null);
    expect((await disconnect()).status).toBe(404);
    expect(auditEvent).not.toHaveBeenCalled();
  });
});

describe("GET /.well-known/oauth-authorization-server/api/auth", () => {
  it("serves the pruned metadata, and 404 while off", async () => {
    const { GET } = await import("@/app/.well-known/oauth-authorization-server/api/auth/route");
    const res = await GET();
    expect(await res.json()).toEqual({ issuer: "i" });
    provider.on = false;
    expect((await GET()).status).toBe(404);
  });
});
