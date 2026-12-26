import { describe, expect, it } from "vitest";
import {
  DEFAULT_OAUTH_PROVIDER_CLIENT_HOSTS,
  isAllowedClientIdUrl,
  oauthProviderScopes,
  parseOAuthProviderClientHosts,
  parseOAuthProviderResources,
} from "@/lib/oauth-provider/config";
import { buildAuthorizePath, buildConnectReturnPath } from "@/lib/oauth-provider/connect-return";
import { publishedProviderMetadata } from "@/lib/oauth-provider/metadata";
import { closedOAuthProviderPaths, oauthProviderIssuer } from "@/lib/oauth-provider/plugins";
import { getSafeReturnTo } from "@/lib/safe-return-to";

/** The pure parts of the OAuth provider (ADR-0004). The flow runs in tests/db/oauth-provider.db.test.ts. */
const NOTES = {
  resource: "https://notes.example.com/mcp",
  name: "Notes",
  scopes: { "notes.write": "Write notes" },
};
const parse = (value: unknown, production = true) =>
  parseOAuthProviderResources(typeof value === "string" ? value : JSON.stringify(value), {
    production,
  });

describe("OAUTH_PROVIDER_RESOURCES", () => {
  it("reads the services, and none from a blank value", () => {
    expect(parse([NOTES])).toEqual({ ok: true, value: [NOTES] });
    expect(parse("  ")).toEqual({ ok: true, value: [] });
    expect(parseOAuthProviderResources(undefined, { production: true })).toEqual({
      ok: true,
      value: [],
    });
  });

  it.each<[string, unknown, RegExp]>([
    ["not JSON", "https://notes.example.com", /JSON array/],
    ["not a list", NOTES, /JSON array/],
    ["an unknown key", [{ ...NOTES, scope: "x" }], /entry 1/],
    ["no name", [{ ...NOTES, name: " " }], /entry 1 .*name/],
    ["a relative URL", [{ ...NOTES, resource: "/mcp" }], /absolute URL/],
    ["another scheme", [{ ...NOTES, resource: "ftp://notes.example.com/" }], /https:/],
    ["credentials", [{ ...NOTES, resource: "https://u:p@notes.example.com/" }], /credentials/],
    ["a fragment", [{ ...NOTES, resource: "https://notes.example.com/#a" }], /fragment/],
    ["a non-canonical URL", [{ ...NOTES, resource: "https://NOTES.example.com/mcp" }], /canonical/],
    ["plain http in production", [{ ...NOTES, resource: "http://notes.example.com/" }], /https:/],
    ["the same service twice", [NOTES, NOTES], /entry 2 repeats/],
    ["no scope", [{ ...NOTES, scopes: {} }], /at least one scope/],
    ["a reserved scope", [{ ...NOTES, scopes: { openid: "Sign in" } }], /reserved/],
    ["a scope with a space", [{ ...NOTES, scopes: { "a b": "Two" } }], /invalid scope/],
  ])("refuses %s", (_name, value, problem) => {
    const result = parse(value);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.problems.join("; ")).toMatch(problem);
  });

  it("takes plain http on this computer, and elsewhere only outside production", () => {
    expect(parse([{ ...NOTES, resource: "http://localhost:4000/mcp" }]).ok).toBe(true);
    expect(parse([{ ...NOTES, resource: "http://notes.test/mcp" }], false).ok).toBe(true);
  });

  it("offers each service's scopes once, plus staying connected", () => {
    expect(oauthProviderScopes([NOTES, NOTES])).toEqual(["offline_access", "notes.write"]);
  });
});

describe("OAUTH_PROVIDER_CLIENT_HOSTS", () => {
  it("defaults to Claude and ChatGPT, and otherwise takes exactly what is listed", () => {
    expect(parseOAuthProviderClientHosts("")).toEqual({
      ok: true,
      value: [...DEFAULT_OAUTH_PROVIDER_CLIENT_HOSTS],
    });
    expect(parseOAuthProviderClientHosts("Claude.ai, claude.ai")).toEqual({
      ok: true,
      value: ["claude.ai"],
    });
  });

  it.each(["https://claude.ai", "*.claude.ai", "claude.ai:443", "claude.ai/x", "localhost"])(
    "refuses %s",
    (entry) => expect(parseOAuthProviderClientHosts(entry).ok).toBe(false),
  );

  it("matches the whole host over https on the default port", () => {
    const allowed = (id: string) => isAllowedClientIdUrl(id, ["claude.ai"]);
    expect(allowed("https://claude.ai/oauth/client.json")).toBe(true);
    for (const id of [
      "http://claude.ai/client.json",
      "https://claude.ai:8443/client.json",
      "https://claude.ai.example/client.json",
      "https://evil.claude.ai/client.json",
      "https://claude.ai@evil.example/client.json",
      "claude",
    ]) {
      expect(allowed(id), id).toBe(false);
    }
  });
});

describe("coming back from sign-in", () => {
  const params = {
    client_id: "https://claude.ai/client.json",
    redirect_uri: "https://claude.ai/callback",
    response_type: "code",
    scope: "notes.write offline_access",
    state: "s&p",
    code_challenge: "abc",
    code_challenge_method: "S256",
    resource: ["https://a.example/mcp", "https://b.example/mcp"],
    sig: "old",
    exp: "1",
    prompt: "login",
    evil: "x",
  };

  it("restarts the same request, without the old signature or the forced sign-in", () => {
    const path = buildAuthorizePath(params)!;
    expect(path.startsWith("/api/auth/oauth2/authorize?")).toBe(true);
    const query = new URLSearchParams(path.slice(path.indexOf("?")));
    expect(query.getAll("resource")).toEqual(params.resource);
    expect(query.get("state")).toBe("s&p");
    for (const dropped of ["sig", "exp", "prompt", "evil"]) expect(query.has(dropped)).toBe(false);
  });

  it("builds a return path that sign-in accepts unchanged", () => {
    const path = buildConnectReturnPath("uk", params)!;
    expect(path.startsWith("/uk/connect?")).toBe(true);
    expect(getSafeReturnTo(path, "uk")).toBe(path);
    expect(buildConnectReturnPath("xx", params)).toMatch(/^\/en\/connect\?/);
  });

  it("refuses a request that names no app, or repeats a parameter", () => {
    expect(buildAuthorizePath({})).toBeNull();
    expect(buildConnectReturnPath("en", { client_id: "x" })).toBeNull();
    expect(buildAuthorizePath({ ...params, client_id: ["a", "b"] })).toBeNull();
  });
});

describe("what is published and what is closed", () => {
  it("leaves the endpoints this app closes out of the metadata", () => {
    const vendor = {
      issuer: "i",
      token_endpoint: "t",
      registration_endpoint: "r",
      introspection_endpoint: "n",
    };
    expect(publishedProviderMetadata(vendor)).toEqual({ issuer: "i", token_endpoint: "t" });
    expect(publishedProviderMetadata({ revocation_endpoint: "v" })).toEqual({
      revocation_endpoint: "v",
      revocation_endpoint_auth_methods_supported: ["none"],
    });
    expect(vendor.registration_endpoint).toBe("r");
  });

  it("closes every endpoint while off, and always the plugin's own metadata", () => {
    expect(closedOAuthProviderPaths(false)).toContain("/oauth2/token");
    expect(closedOAuthProviderPaths(true)).toEqual(["/.well-known/oauth-authorization-server"]);
    expect(oauthProviderIssuer("https://app.example.com/")).toBe(
      "https://app.example.com/api/auth",
    );
  });
});
