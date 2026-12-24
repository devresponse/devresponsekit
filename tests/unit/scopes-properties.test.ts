import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import {
  API_SCOPE_CATALOG,
  intersectScopes,
  isKnownScope,
  isWildcardScope,
  normalizeScopes,
  scopeMatches,
  scopesAuthorize,
  ungrantableScopes,
  ungrantableScopesForCaller,
} from "@/lib/api-auth/scopes";
import { reachesAccountWriteScope, unissuableScopes } from "@/lib/api-auth/issuance";

/**
 * PROPERTY-BASED tests for the permission ∩ scope algebra (fast-check). Example
 * tests pin known cases; these bound the whole input space, so a refactor that
 * lets a credential out-scope itself — the class behind the P0-2/P1-1 audit
 * findings — fails here even without a hand-written example.
 */

// Two-segment prefixes present in the catalog, used to build valid wildcards.
const PREFIXES = [...new Set(API_SCOPE_CATALOG.map((k) => k.split(".").slice(0, 2).join(".")))];

const knownScope = fc.constantFrom(...API_SCOPE_CATALOG);
const wildcard = fc.constantFrom(...PREFIXES).map((p) => `${p}.*`);
// A grant/requested scope: a mix of known keys, wildcards, the `*` sugar, and
// arbitrary junk — so the properties hold across hostile input, not just valid.
const anyScope = fc.oneof(knownScope, wildcard, fc.constant("*"), fc.string());
const scopeList = fc.array(anyScope, { maxLength: 8 });

describe("permission ∩ scope algebra (properties)", () => {
  it("a null grant authorizes every required permission (cookie full authority)", () => {
    fc.assert(fc.property(anyScope, (r) => scopesAuthorize(null, r) === true));
  });

  it("scopesAuthorize is exactly 'some granted scope matches'", () => {
    fc.assert(
      fc.property(scopeList, anyScope, (grant, r) => {
        expect(scopesAuthorize(grant, r)).toBe(grant.some((g) => scopeMatches(g, r)));
      }),
    );
  });

  it("an exact-held scope authorizes itself", () => {
    fc.assert(
      fc.property(knownScope, (s) => {
        expect(scopeMatches(s, s)).toBe(true);
        expect(scopesAuthorize([s], s)).toBe(true);
      }),
    );
  });

  it("a wildcard authorizes exactly the keys under its prefix (nothing else)", () => {
    fc.assert(
      fc.property(fc.constantFrom(...PREFIXES), knownScope, (prefix, key) => {
        expect(scopeMatches(`${prefix}.*`, key)).toBe(key.startsWith(`${prefix}.`));
      }),
    );
  });

  it("KEY INVARIANT: a bearer credential can never grant a scope its own grant does not authorize", () => {
    fc.assert(
      fc.property(scopeList, scopeList, scopeList, (callerPerms, grant, requested) => {
        const ungrantable = new Set(ungrantableScopesForCaller(callerPerms, grant, requested));
        for (const r of requested) {
          if (!ungrantable.has(r)) {
            // Allowed to grant r ⟹ r is a known scope AND authorized by the
            // credential's own granted scopes. A scoped-down key can't mint up.
            expect(isKnownScope(r)).toBe(true);
            expect(scopesAuthorize(grant, r)).toBe(true);
          }
        }
      }),
    );
  });

  it("F-05 INVARIANT: on behalf of another, nothing is conferred beyond scope ∩ the issuer's permissions", () => {
    fc.assert(
      fc.property(scopeList, scopeList, scopeList, (perms, grant, requested) => {
        const refused = new Set(
          unissuableScopes({
            issuer: {
              appUserId: "issuer",
              permissions: perms,
              grantedScopes: grant,
              impersonatorId: null,
            },
            ownerAppUserId: "someone-else",
            scopes: requested,
          }),
        );
        for (const r of requested) {
          const withinGrant = isKnownScope(r) && scopesAuthorize(grant, r);
          const withinPerms = ungrantableScopes(perms, [r]).length === 0;
          if (!refused.has(r)) {
            // Allowed ⟹ the grant authorizes it AND the issuer's live permissions cover it.
            expect(withinGrant && withinPerms).toBe(true);
          } else if (withinGrant && withinPerms && !reachesAccountWriteScope(r)) {
            // Refused although both halves allow it and it writes no account: over-refusal.
            expect.fail(`over-refused ${r}`);
          }
        }
      }),
    );
  });

  it("F-71 INVARIANT: intersectScopes authorizes exactly what BOTH grants authorize", () => {
    // The resolver caps a token's scopes at its client's current ones with
    // this, so it must never keep a scope either side lacks (a narrowed
    // client's old token would act beyond the ceiling) nor drop one both hold
    // (a scope the client still has would stop working).
    fc.assert(
      fc.property(scopeList, scopeList, anyScope, (a, b, r) => {
        expect(scopesAuthorize(intersectScopes(a, b), r)).toBe(
          scopesAuthorize(a, r) && scopesAuthorize(b, r),
        );
      }),
    );
  });

  it("a cookie session (null grant) delegates exactly to ungrantableScopes", () => {
    fc.assert(
      fc.property(scopeList, scopeList, (perms, requested) => {
        expect(ungrantableScopesForCaller(perms, null, requested)).toEqual(
          ungrantableScopes(perms, requested),
        );
      }),
    );
  });

  it("ungrantableScopes always returns a subset of the requested scopes", () => {
    fc.assert(
      fc.property(scopeList, scopeList, (perms, requested) => {
        const req = new Set(requested);
        for (const s of ungrantableScopes(perms, requested)) expect(req.has(s)).toBe(true);
      }),
    );
  });

  it("normalizeScopes is idempotent, trimmed, deduped, and never empty", () => {
    fc.assert(
      fc.property(fc.array(fc.string()), (raw) => {
        const n = normalizeScopes(raw);
        expect(normalizeScopes(n)).toEqual(n); // idempotent
        expect(new Set(n).size).toBe(n.length); // deduped
        for (const s of n) {
          expect(s).toBe(s.trim()); // trimmed
          expect(s.length).toBeGreaterThan(0); // non-empty
        }
      }),
    );
  });

  // Negative cases — the properties above assert what IS grantable/known; these
  // pin what is NOT, killing mutants that make the classifiers always-true.
  it("rejects an unknown scope as not-known and not-grantable", () => {
    expect(isKnownScope("totally.made.up.scope")).toBe(false);
    expect(ungrantableScopes(["admin.users.read"], ["totally.made.up.scope"])).toEqual([
      "totally.made.up.scope",
    ]);
    // Even a null (full-authority) grant cannot confer an UNKNOWN scope.
    expect(ungrantableScopesForCaller([], null, ["totally.made.up.scope"])).toEqual([
      "totally.made.up.scope",
    ]);
  });

  it("does not treat a concrete (non-`.*`) key as a wildcard", () => {
    expect(isWildcardScope("admin.users.read")).toBe(false);
    expect(isWildcardScope("admin.users.*")).toBe(true);
    // A concrete grant matches ONLY itself, never a sibling under its prefix.
    expect(scopeMatches("admin.users.read", "admin.users.delete")).toBe(false);
  });

  it("`*` sugar authorizes everything but a prefix wildcard does not", () => {
    expect(scopesAuthorize(["*"], "admin.orgs.delete")).toBe(true);
    expect(scopesAuthorize(["admin.users.*"], "admin.orgs.delete")).toBe(false);
  });
});
