import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NextRequest } from "next/server";
import type * as AuthStatusModule from "@/lib/auth-status";
import type * as InvitationsRoute from "@/app/api/administrator/organizations/[id]/invitations/route";
import type * as InvitationByIdRoute from "@/app/api/administrator/organizations/[id]/invitations/[invitationId]/route";
import type * as ResendRoute from "@/app/api/administrator/organizations/[id]/invitations/[invitationId]/resend/route";
import type * as MailBudgetModule from "@/lib/admin/admin-mail-budget.server";
import type * as InMemoryLimiter from "@/lib/http/rate-limit.server";
import { pgUniqueViolation } from "../helpers/pg-errors";

/**
 * Integration tests for the invitation admin endpoints:
 *
 *   /api/administrator/organizations/:id/invitations                     (GET/POST)
 *   /api/administrator/organizations/:id/invitations/:invitationId       (DELETE)
 *   /api/administrator/organizations/:id/invitations/:invitationId/resend (POST)
 *
 * The DB layer and the invitations lib are stubbed — these pin the handler
 * contract: permission gates, machine codes (member_exists /
 * invitation_exists / role_not_found / invitation_not_found), outbox email
 * dispatch, and audit emission. ADR-0001 foreign-org scoping is covered in
 * org-scoped-admin-routes; the lib itself in tests/unit/invitations.test.ts.
 */
const sessionGetter = vi.fn();
const accessGetter = vi.fn();
const auditMock = vi.fn();
const selectFirst = vi.fn();
const executeMock = vi.fn();
/** F-74: each comparison a `where((eb) => …)` callback built, as `eb(...)` args. */
const ebCalls: unknown[][] = [];
const sendEmailMock = vi.fn();
const createInvitationMock = vi.fn();
const revokeInvitationMock = vi.fn();
const regenerateMock = vi.fn();
const inviterStandingMock = vi.fn();
// F-64: create and resend take their per-actor budget from the SHARED bucket,
// and spend the org's daily admin-mail budget; a resend also spends the
// invitation's cooldown. Those budgets are pinned in
// tests/unit/admin-mail-budget.test.ts and tests/db/admin-mail-budget.db.test.ts;
// here, that the routes ask them, with what, and in which order.
const sharedLimitMock = vi.fn();
const orgMailBudgetMock = vi.fn();
const recipientCooldownMock = vi.fn();
// F-102: the language the routes write the email in. Its resolution is pinned
// in tests/unit/admin-mail-locale.test.ts; here, what the routes ask it and
// that they send what it answers.
const mailLocaleMock = vi.fn();

vi.mock("@/lib/auth-guard", () => ({
  getCurrentSession: () => sessionGetter(),
}));
vi.mock("@/lib/auth-status", async () => {
  const actual = await vi.importActual<typeof AuthStatusModule>("@/lib/auth-status");
  return { ...actual, getUserAccessContext: (id: string) => accessGetter(id) };
});
vi.mock("@/lib/audit.server", () => ({
  auditEvent: (...args: unknown[]) => auditMock(...args),
}));
vi.mock("@/lib/email/send.server", () => ({
  sendAppEmail: (...args: unknown[]) => sendEmailMock(...args),
}));
// No database here: the shared bucket is answered by the in-memory limiter
// (the same 429 envelope), after recording the call.
vi.mock("@/lib/http/rate-limit-shared.server", () => ({
  enforceSharedRateLimit: async (...a: Parameters<typeof InMemoryLimiter.enforceRateLimit>) => {
    sharedLimitMock(...a);
    return (await import("@/lib/http/rate-limit.server")).enforceRateLimit(...a);
  },
}));
vi.mock("@/lib/admin/admin-mail-budget.server", async () => {
  const actual = await vi.importActual<typeof MailBudgetModule>(
    "@/lib/admin/admin-mail-budget.server",
  );
  return {
    ...actual,
    enforceOrgAdminMailBudget: (...a: unknown[]) => orgMailBudgetMock(...a),
    enforceRecipientCooldown: (...a: unknown[]) => recipientCooldownMock(...a),
  };
});
vi.mock("@/lib/admin/admin-mail-locale.server", () => ({
  adminMailLocale: (...a: unknown[]) => mailLocaleMock(...a),
}));
const sendInvitationEmailMock = vi.fn();
vi.mock("@/lib/invitations.server", () => ({
  createInvitation: (...args: unknown[]) => createInvitationMock(...args),
  revokeInvitation: (...args: unknown[]) => revokeInvitationMock(...args),
  regenerateInvitationToken: (...args: unknown[]) => regenerateMock(...args),
  enforceInviterStanding: (...args: unknown[]) => inviterStandingMock(...args),
  sendInvitationEmail: (...args: unknown[]) => sendInvitationEmailMock(...args),
  buildInvitationAcceptUrl: (token: string) => `http://test.local/en/invite?token=${token}`,
}));

vi.mock("@/db/database", () => {
  function makeChain(): unknown {
    const handler: ProxyHandler<object> = {
      get(_t, prop) {
        if (prop === "executeTakeFirst") return selectFirst;
        if (prop === "executeTakeFirstOrThrow") return selectFirst;
        if (prop === "execute") return executeMock;
        return (...args: unknown[]) => {
          const cb = args[0];
          if (typeof cb === "function") {
            try {
              (cb as (eb: unknown) => unknown)(
                new Proxy(() => ({}), {
                  get: () => () => ({}),
                  apply: (_target, _this, args: unknown[]) => {
                    // Only a filter's: the select's derived-status CASE
                    // builds the same `expires_at <= now()` comparison.
                    if (prop === "where") ebCalls.push(args);
                    return {};
                  },
                }),
              );
            } catch {
              /* ignore */
            }
          }
          return makeChain();
        };
      },
    };
    return new Proxy({}, handler);
  }
  return {
    db: {
      selectFrom: () => makeChain(),
      insertInto: () => makeChain(),
      updateTable: () => makeChain(),
      deleteFrom: () => makeChain(),
    },
  };
});

const ORG_ID = "a1b2c3d4-e5f6-7890-abcd-ef1234567890";
const INVITATION_ID = "b2c3d4e5-f6a7-8901-bcde-f12345678901";
const ROLE_ID = "c3d4e5f6-a7b8-4012-8def-123456789012";
const BASE = `http://test.local/api/administrator/organizations/${ORG_ID}/invitations`;

const ORG_ROW = { id: ORG_ID, slug: "test-org", name: "Test Org", status: "active" };
// F-09: the same org, suspended by a superadmin.
const SUSPENDED_ORG_ROW = { ...ORG_ROW, status: "suspended" };
// The resend route's lookup of a pending invitation (F-149: with its inviter).
const PENDING_INVITATION = {
  id: INVITATION_ID,
  email: "ada@example.com",
  role_id: ROLE_ID,
  invited_by: "inviter-app-user",
};

function getReq(url: string): NextRequest {
  return { nextUrl: new URL(url), headers: new Headers() } as unknown as NextRequest;
}
function jsonReq(url: string, body: unknown): NextRequest {
  return {
    nextUrl: new URL(url),
    headers: new Headers({ "content-type": "application/json" }),
    json: async () => body,
  } as unknown as NextRequest;
}

const OK_ACCESS = (perms: string[]) => ({
  appUserId: "admin-app-user",
  primaryEmail: "admin@x.com",
  status: "active",
  organizationId: null,
  membershipStatus: "active",
  preferredLocale: "en",
  permissions: [...perms, "superuser"],
});
const ORG_ADMIN = (perms: string[]) => ({
  ...OK_ACCESS(perms),
  organizationId: ORG_ID,
  permissions: perms,
});

let listGET: typeof InvitationsRoute.GET;
let createPOST: typeof InvitationsRoute.POST;
let revokeDELETE: typeof InvitationByIdRoute.DELETE;
let resendPOST: typeof ResendRoute.POST;

const listCtx = () => ({ params: Promise.resolve({ id: ORG_ID }) });
const itemCtx = () => ({
  params: Promise.resolve({ id: ORG_ID, invitationId: INVITATION_ID }),
});

beforeEach(async () => {
  for (const m of [
    sessionGetter,
    accessGetter,
    auditMock,
    selectFirst,
    executeMock,
    sendEmailMock,
    createInvitationMock,
    revokeInvitationMock,
    regenerateMock,
    inviterStandingMock,
    sendInvitationEmailMock,
    sharedLimitMock,
    orgMailBudgetMock,
    recipientCooldownMock,
    mailLocaleMock,
  ])
    m.mockReset();
  ebCalls.length = 0;
  orgMailBudgetMock.mockResolvedValue(null);
  mailLocaleMock.mockResolvedValue("fr");
  recipientCooldownMock.mockResolvedValue(null);
  sessionGetter.mockResolvedValue({ user: { id: "ba-admin" } });
  selectFirst.mockResolvedValue(ORG_ROW);
  executeMock.mockResolvedValue([]);
  sendEmailMock.mockResolvedValue({ outboxId: "out-1", status: "logged" });
  // F-104: the routes read what became of the email.
  sendInvitationEmailMock.mockResolvedValue({ outboxId: "out-1", status: "sent" });
  createInvitationMock.mockResolvedValue({
    id: INVITATION_ID,
    plaintextToken: "tok-plain",
    expiresAt: new Date("2026-08-01T00:00:00Z"),
  });
  revokeInvitationMock.mockResolvedValue(true);
  regenerateMock.mockResolvedValue({
    plaintextToken: "tok-rotated",
    expiresAt: new Date("2026-08-01T00:00:00Z"),
  });
  inviterStandingMock.mockResolvedValue(true);
  ({ GET: listGET, POST: createPOST } =
    await import("@/app/api/administrator/organizations/[id]/invitations/route"));
  ({ DELETE: revokeDELETE } =
    await import("@/app/api/administrator/organizations/[id]/invitations/[invitationId]/route"));
  ({ POST: resendPOST } =
    await import("@/app/api/administrator/organizations/[id]/invitations/[invitationId]/resend/route"));
});
afterEach(() => vi.resetModules());

describe("GET /api/administrator/organizations/:id/invitations", () => {
  it("returns 403 when caller lacks admin.orgs.read", async () => {
    accessGetter.mockResolvedValue(ORG_ADMIN(["shell.view"]));
    expect((await listGET(getReq(BASE), listCtx())).status).toBe(403);
  });

  it("returns the standard list envelope", async () => {
    accessGetter.mockResolvedValue(OK_ACCESS(["admin.orgs.read"]));
    executeMock.mockResolvedValue([
      {
        id: INVITATION_ID,
        email: "ada@example.com",
        status: "pending",
        role_id: null,
        role_name: null,
        invited_by_display_name: "Admin Ada",
        expires_at: "2026-08-01T00:00:00Z",
        accepted_at: null,
        created_at: "2026-07-05T00:00:00Z",
        updated_at: "2026-07-05T00:00:00Z",
        total: "1",
      },
    ]);
    const res = await listGET(getReq(BASE), listCtx());
    expect(res.status).toBe(200);
    const body = (await res.json()) as { items: unknown[] };
    expect(body.items).toHaveLength(1);
  });

  // F-74: a repeated `status` used to be dropped, which listed every
  // invitation. tests/db/admin-list-repeated-filters.db.test.ts runs it
  // against Postgres.
  it("matches any of a repeated status, the derived ones by their own predicate", async () => {
    accessGetter.mockResolvedValue(OK_ACCESS(["admin.orgs.read"]));
    const expiresAfterNow = (call: unknown[]) => call[0] === "i.expires_at" && call[1] === ">";
    const expiresByNow = (call: unknown[]) => call[0] === "i.expires_at" && call[1] === "<=";

    let res = await listGET(
      getReq(`${BASE}?filter[status]=expired&filter[status]=accepted`),
      listCtx(),
    );
    expect(res.status).toBe(200);
    expect(ebCalls).toContainEqual(["i.status", "in", ["accepted"]]);
    expect(ebCalls.some(expiresByNow)).toBe(true);
    expect(ebCalls.some(expiresAfterNow)).toBe(false);

    ebCalls.length = 0;
    res = await listGET(getReq(`${BASE}?filter[status]=pending&filter[status]=revoked`), listCtx());
    expect(res.status).toBe(200);
    expect(ebCalls).toContainEqual(["i.status", "in", ["revoked"]]);
    expect(ebCalls.some(expiresAfterNow)).toBe(true);
    expect(ebCalls.some(expiresByNow)).toBe(false);
  });
});

describe("POST /api/administrator/organizations/:id/invitations", () => {
  it("returns 403 when caller lacks admin.orgs.manage, even holding admin.orgs.update (F-69)", async () => {
    accessGetter.mockResolvedValue(ORG_ADMIN(["admin.orgs.read", "admin.orgs.update"]));
    const res = await createPOST(jsonReq(BASE, { email: "a@b.co" }), listCtx());
    expect(res.status).toBe(403);
    expect(createInvitationMock).not.toHaveBeenCalled();
  });

  it("rejects an invalid email with 400", async () => {
    accessGetter.mockResolvedValue(OK_ACCESS(["admin.orgs.manage"]));
    const res = await createPOST(jsonReq(BASE, { email: "not-an-email" }), listCtx());
    expect(res.status).toBe(400);
  });

  it("returns 404 role_not_found for a role outside this org", async () => {
    accessGetter.mockResolvedValue(OK_ACCESS(["admin.orgs.manage"]));
    selectFirst.mockResolvedValueOnce(ORG_ROW).mockResolvedValueOnce(undefined); // role lookup misses
    const res = await createPOST(
      jsonReq(BASE, { email: "ada@example.com", roleId: ROLE_ID }),
      listCtx(),
    );
    expect(res.status).toBe(404);
    expect(((await res.json()) as { error: string }).error).toBe("role_not_found");
  });

  // AUTHZ-3 conferral cap on the attached role (review #6). The DB proxy
  // serves permissionKeysForRoles(...) through `executeMock`, so its return
  // value IS the permission set the requested role confers.
  describe("roleId conferral guard (AUTHZ-3, review #6)", () => {
    const withRole = () => jsonReq(BASE, { email: "ada@example.com", roleId: ROLE_ID });
    const roleFound = () =>
      selectFirst
        .mockResolvedValueOnce(ORG_ROW) // org load
        .mockResolvedValueOnce({ id: ROLE_ID }) // role belongs to this org
        .mockResolvedValueOnce(undefined); // no active member

    it("403 forbidden when an org admin invites with a role granting `superuser`", async () => {
      accessGetter.mockResolvedValue(ORG_ADMIN(["admin.orgs.manage"]));
      roleFound();
      executeMock.mockResolvedValue([{ key: "superuser" }]);
      const res = await createPOST(withRole(), listCtx());
      expect(res.status).toBe(403);
      expect(((await res.json()) as { error: string }).error).toBe("forbidden");
      expect(createInvitationMock).not.toHaveBeenCalled();
      expect(sendInvitationEmailMock).not.toHaveBeenCalled();
      // F-58: the attempt is on record under this org, naming the address and
      // the role it would have carried. The only row: nothing was sent.
      expect(auditMock).toHaveBeenCalledTimes(1);
      expect(auditMock).toHaveBeenCalledWith(
        expect.objectContaining({
          eventType: "admin.permission.conferral_denied",
          outcome: "denied",
          actorBetterAuthUserId: "ba-admin",
          appUserId: null,
          organizationId: ORG_ID,
          email: "ada@example.com",
          reason: "unheld_permissions",
          metadata: {
            action: "invitation_create",
            roleId: ROLE_ID,
            unheldPermissions: ["superuser"],
          },
        }),
      );
    });

    it("403 forbidden when the role confers a permission the org admin does not hold", async () => {
      accessGetter.mockResolvedValue(ORG_ADMIN(["admin.orgs.manage", "admin.users.read"]));
      roleFound();
      executeMock.mockResolvedValue([{ key: "admin.users.read" }, { key: "admin.users.delete" }]);
      const res = await createPOST(withRole(), listCtx());
      expect(res.status).toBe(403);
      expect(createInvitationMock).not.toHaveBeenCalled();
      // Only what the inviter could not confer, not the whole role.
      expect(auditMock).toHaveBeenCalledWith(
        expect.objectContaining({
          eventType: "admin.permission.conferral_denied",
          metadata: expect.objectContaining({ unheldPermissions: ["admin.users.delete"] }),
        }),
      );
    });

    it("201 when the role's permissions are a subset of what the org admin holds", async () => {
      accessGetter.mockResolvedValue(ORG_ADMIN(["admin.orgs.manage", "admin.users.read"]));
      roleFound();
      executeMock.mockResolvedValue([{ key: "admin.users.read" }]);
      const res = await createPOST(withRole(), listCtx());
      expect(res.status).toBe(201);
      expect(createInvitationMock).toHaveBeenCalledWith(
        expect.objectContaining({ organizationId: ORG_ID, roleId: ROLE_ID }),
      );
    });

    it("201 for a SUPERADMIN cookie session inviting with a `superuser` role", async () => {
      accessGetter.mockResolvedValue(OK_ACCESS(["admin.orgs.manage"]));
      roleFound();
      executeMock.mockResolvedValue([{ key: "superuser" }]);
      const res = await createPOST(withRole(), listCtx());
      expect(res.status).toBe(201);
      expect(createInvitationMock).toHaveBeenCalledWith(
        expect.objectContaining({ roleId: ROLE_ID }),
      );
    });
  });

  it("returns 409 member_exists when the address already belongs to an active member", async () => {
    accessGetter.mockResolvedValue(OK_ACCESS(["admin.orgs.manage"]));
    selectFirst.mockResolvedValueOnce(ORG_ROW).mockResolvedValueOnce({ id: "m-1" }); // active-member lookup hits
    const res = await createPOST(jsonReq(BASE, { email: "ada@example.com" }), listCtx());
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toBe("member_exists");
  });

  it("returns 409 invitation_exists on the pending-unique violation, whatever the server's message language (F-132)", async () => {
    accessGetter.mockResolvedValue(OK_ACCESS(["admin.orgs.manage"]));
    selectFirst.mockResolvedValueOnce(ORG_ROW).mockResolvedValueOnce(undefined);
    createInvitationMock.mockRejectedValue(
      pgUniqueViolation("idx_app_org_invitations_pending_unique"),
    );
    const res = await createPOST(jsonReq(BASE, { email: "ada@example.com" }), listCtx());
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toBe("invitation_exists");
  });

  it("does not report a 23505 on the table's other unique key as invitation_exists (F-132)", async () => {
    accessGetter.mockResolvedValue(OK_ACCESS(["admin.orgs.manage"]));
    selectFirst.mockResolvedValueOnce(ORG_ROW).mockResolvedValueOnce(undefined);
    // A token-hash collision says nothing about a pending invitation for this
    // address. In English, which the old message match claimed as invitation_exists.
    createInvitationMock.mockRejectedValue(
      pgUniqueViolation("app_organization_invitations_token_hash_key", "en"),
    );
    const res = await createPOST(jsonReq(BASE, { email: "ada@example.com" }), listCtx());
    expect(res.status).toBe(500);
    expect(((await res.json()) as { error: string }).error).toBe("internal_error");
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  it("creates, sends the invitation email, and audits", async () => {
    accessGetter.mockResolvedValue(OK_ACCESS(["admin.orgs.manage"]));
    // org load (shared helper), then the active-member check. The inviter
    // lookup + render now live inside the mocked sendInvitationEmail.
    selectFirst.mockResolvedValueOnce(ORG_ROW).mockResolvedValueOnce(undefined); // no active member
    const res = await createPOST(jsonReq(BASE, { email: "Ada@Example.com " }), listCtx());
    expect(res.status).toBe(201);
    expect(createInvitationMock).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: ORG_ID, email: "ada@example.com" }),
    );
    expect(sendInvitationEmailMock).toHaveBeenCalledWith({
      to: "ada@example.com",
      // ADR-0001 / review #220: the outbox row is attributed to the inviting
      // org, so its admins can see the invitation in their own Email workspace
      // (the accept token in that row is redacted — review #21).
      organizationId: ORG_ID,
      organizationName: "Test Org",
      inviterAppUserId: "admin-app-user",
      plaintextToken: "tok-plain",
      // F-102: the language `adminMailLocale` answered, for the email and its link.
      locale: "fr",
    });
    expect(auditMock).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: "admin.organization.invitation_created",
        organizationId: ORG_ID,
      }),
    );
    // F-104: the answer and the audit row say the email went out.
    expect(await res.json()).toMatchObject({ ok: true, id: INVITATION_ID });
    expect(auditMock).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: "success",
        metadata: expect.objectContaining({ outboxId: "out-1", emailStatus: "sent" }),
      }),
    );
  });
});

describe("F-09 — no invitations into an organization that is not active", () => {
  it.each(["suspended", "archived", "pending"])(
    "POST: 409 organization_not_active for a %s org — nothing created, nothing mailed",
    async (status) => {
      // A superadmin can still open a suspended org (loading is status-agnostic
      // so it can be inspected and reactivated), but a link into it would be
      // dead on arrival: `findValidInvitationByToken` refuses it.
      accessGetter.mockResolvedValue(OK_ACCESS(["admin.orgs.manage"]));
      selectFirst.mockResolvedValueOnce({ ...ORG_ROW, status });
      const res = await createPOST(jsonReq(BASE, { email: "ada@example.com" }), listCtx());
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({
        error: "organization_not_active",
        message: "errors.organization_not_active",
      });
      expect(createInvitationMock).not.toHaveBeenCalled();
      expect(sendInvitationEmailMock).not.toHaveBeenCalled();
      expect(auditMock).not.toHaveBeenCalledWith(
        expect.objectContaining({ eventType: "admin.organization.invitation_created" }),
      );
    },
  );

  it("resend: 409 organization_not_active — the invitee's current link is NOT rotated away", async () => {
    accessGetter.mockResolvedValue(OK_ACCESS(["admin.orgs.manage"]));
    selectFirst
      .mockResolvedValueOnce(SUSPENDED_ORG_ROW)
      .mockResolvedValueOnce({ id: INVITATION_ID, email: "ada@example.com" });
    const res = await resendPOST(getReq(`${BASE}/${INVITATION_ID}/resend`), itemCtx());
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toBe("organization_not_active");
    expect(regenerateMock).not.toHaveBeenCalled();
    expect(sendInvitationEmailMock).not.toHaveBeenCalled();
    // Nor is it voided: it can be resent once the org is reactivated.
    expect(inviterStandingMock).not.toHaveBeenCalled();
  });

  it("revoke still works in a suspended org (cleanup is always allowed)", async () => {
    accessGetter.mockResolvedValue(OK_ACCESS(["admin.orgs.manage"]));
    selectFirst.mockResolvedValueOnce(SUSPENDED_ORG_ROW);
    const res = await revokeDELETE(getReq(`${BASE}/${INVITATION_ID}`), itemCtx());
    expect(res.status).toBe(200);
    expect(revokeInvitationMock).toHaveBeenCalled();
  });
});

describe("DELETE /api/administrator/organizations/:id/invitations/:invitationId", () => {
  it("returns 403 when caller lacks admin.orgs.manage, even holding admin.orgs.update (F-69)", async () => {
    accessGetter.mockResolvedValue(ORG_ADMIN(["admin.orgs.read", "admin.orgs.update"]));
    const res = await revokeDELETE(getReq(`${BASE}/${INVITATION_ID}`), itemCtx());
    expect(res.status).toBe(403);
    expect(revokeInvitationMock).not.toHaveBeenCalled();
  });

  it("returns 404 invitation_not_found when nothing pending was revoked", async () => {
    accessGetter.mockResolvedValue(OK_ACCESS(["admin.orgs.manage"]));
    revokeInvitationMock.mockResolvedValue(false);
    const res = await revokeDELETE(getReq(`${BASE}/${INVITATION_ID}`), itemCtx());
    expect(res.status).toBe(404);
    expect(((await res.json()) as { error: string }).error).toBe("invitation_not_found");
  });

  it("revokes and audits", async () => {
    accessGetter.mockResolvedValue(OK_ACCESS(["admin.orgs.manage"]));
    const res = await revokeDELETE(getReq(`${BASE}/${INVITATION_ID}`), itemCtx());
    expect(res.status).toBe(200);
    expect(auditMock).toHaveBeenCalledWith(
      expect.objectContaining({ eventType: "admin.organization.invitation_revoked" }),
    );
  });
});

describe("POST .../invitations/:invitationId/resend", () => {
  it("returns 403 when caller lacks admin.orgs.manage, even holding admin.orgs.update (F-69)", async () => {
    accessGetter.mockResolvedValue(ORG_ADMIN(["admin.orgs.read", "admin.orgs.update"]));
    const res = await resendPOST(getReq(`${BASE}/${INVITATION_ID}/resend`), itemCtx());
    expect(res.status).toBe(403);
    expect(regenerateMock).not.toHaveBeenCalled();
    expect(sendInvitationEmailMock).not.toHaveBeenCalled();
  });

  it("returns 404 for an unknown invitation", async () => {
    accessGetter.mockResolvedValue(OK_ACCESS(["admin.orgs.manage"]));
    selectFirst.mockResolvedValueOnce(ORG_ROW).mockResolvedValueOnce(undefined);
    const res = await resendPOST(getReq(`${BASE}/${INVITATION_ID}/resend`), itemCtx());
    expect(res.status).toBe(404);
  });

  it("rotates the token, re-sends, and audits", async () => {
    accessGetter.mockResolvedValue(OK_ACCESS(["admin.orgs.manage"]));
    // org load (shared helper), then the invitation lookup. The inviter
    // lookup + render live inside the mocked sendInvitationEmail.
    selectFirst.mockResolvedValueOnce(ORG_ROW).mockResolvedValueOnce(PENDING_INVITATION);
    const res = await resendPOST(getReq(`${BASE}/${INVITATION_ID}/resend`), itemCtx());
    expect(res.status).toBe(200);
    // F-149: the original inviter's standing was asked first, and held.
    expect(inviterStandingMock).toHaveBeenCalledWith(
      expect.objectContaining({
        invitation: {
          id: INVITATION_ID,
          organizationId: ORG_ID,
          email: "ada@example.com",
          roleId: ROLE_ID,
          invitedByAppUserId: "inviter-app-user",
        },
        actorBetterAuthUserId: "ba-admin",
      }),
    );
    expect(regenerateMock).toHaveBeenCalledWith({
      invitationId: INVITATION_ID,
      organizationId: ORG_ID,
    });
    // Pinned as an EXACT object, like the create case: TypeScript catches a
    // DROPPED `organizationId` (the input type requires it) but not a WRONG
    // value, and `app_outbox.organization_id` is exactly what
    // GET /administrator/email/outbox filters on — a wrong id here surfaces a
    // resent invitation inside another tenant's Email workspace (review #220).
    expect(sendInvitationEmailMock).toHaveBeenCalledWith({
      to: "ada@example.com",
      organizationId: ORG_ID,
      organizationName: "Test Org",
      inviterAppUserId: "admin-app-user",
      plaintextToken: "tok-rotated",
      locale: "fr",
    });
    expect(auditMock).toHaveBeenCalledWith(
      expect.objectContaining({ eventType: "admin.organization.invitation_resent" }),
    );
  });

  it("F-149: 409 invitation_inviter_lacks_standing, and no fresh link, when the original inviter can no longer invite", async () => {
    // The inviter was banned, removed or demoted since. Acceptance would void
    // the invitation, so the resend must not answer 200 and mail a link that
    // cannot work: `enforceInviterStanding` voids it here and says no.
    accessGetter.mockResolvedValue(OK_ACCESS(["admin.orgs.manage"]));
    selectFirst.mockResolvedValueOnce(ORG_ROW).mockResolvedValueOnce(PENDING_INVITATION);
    inviterStandingMock.mockResolvedValue(false);
    const res = await resendPOST(getReq(`${BASE}/${INVITATION_ID}/resend`), itemCtx());
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      error: "invitation_inviter_lacks_standing",
      message: "errors.invitation_inviter_lacks_standing",
    });
    expect(inviterStandingMock).toHaveBeenCalledWith(
      expect.objectContaining({
        invitation: expect.objectContaining({
          id: INVITATION_ID,
          invitedByAppUserId: "inviter-app-user",
        }),
        actorBetterAuthUserId: "ba-admin",
      }),
    );
    expect(regenerateMock).not.toHaveBeenCalled();
    expect(sendInvitationEmailMock).not.toHaveBeenCalled();
    expect(auditMock).not.toHaveBeenCalledWith(
      expect.objectContaining({ eventType: "admin.organization.invitation_resent" }),
    );
  });
});

describe("F-64: invitation mail is budgeted across instances", () => {
  const tooMany = () => new Response(JSON.stringify({ error: "rate_limited" }), { status: 429 });
  const resend = () => resendPOST(getReq(`${BASE}/${INVITATION_ID}/resend`), itemCtx());

  it("create and resend take the per-actor budget from the SHARED bucket", async () => {
    accessGetter.mockResolvedValue(ORG_ADMIN(["admin.orgs.manage"]));
    selectFirst.mockResolvedValueOnce(ORG_ROW).mockResolvedValueOnce(undefined);
    expect((await createPOST(jsonReq(BASE, { email: "ada@example.com" }), listCtx())).status).toBe(
      201,
    );
    selectFirst.mockResolvedValueOnce(ORG_ROW).mockResolvedValueOnce(PENDING_INVITATION);
    expect((await resend()).status).toBe(200);
    expect(sharedLimitMock).toHaveBeenCalledTimes(2);
    for (const call of sharedLimitMock.mock.calls) {
      expect(call.slice(0, 3)).toEqual([
        "admin.orgs.invitations",
        "ba-admin",
        { capacity: 30, refillPerSec: 1 },
      ]);
    }
  });

  it("create: an org admin spends the org's daily budget, and a spent one creates and mails nothing", async () => {
    accessGetter.mockResolvedValue(ORG_ADMIN(["admin.orgs.manage"]));
    selectFirst.mockResolvedValueOnce(ORG_ROW).mockResolvedValueOnce(undefined);
    orgMailBudgetMock.mockResolvedValue(tooMany());
    const res = await createPOST(jsonReq(BASE, { email: "ada@example.com" }), listCtx());
    expect(res.status).toBe(429);
    expect(orgMailBudgetMock).toHaveBeenCalledWith(
      expect.objectContaining({ betterAuthUserId: "ba-admin" }),
      ORG_ID,
      expect.anything(),
    );
    expect(createInvitationMock).not.toHaveBeenCalled();
    expect(sendInvitationEmailMock).not.toHaveBeenCalled();
    expect(auditMock).not.toHaveBeenCalled();
  });

  it("resend: the invitation's cooldown is asked after the budget, and a cooling one is neither rotated nor mailed", async () => {
    accessGetter.mockResolvedValue(ORG_ADMIN(["admin.orgs.manage"]));
    selectFirst.mockResolvedValueOnce(ORG_ROW).mockResolvedValueOnce(PENDING_INVITATION);
    recipientCooldownMock.mockResolvedValue(tooMany());
    const res = await resend();
    expect(res.status).toBe(429);
    expect(orgMailBudgetMock).toHaveBeenCalledWith(expect.anything(), ORG_ID, expect.anything());
    expect(recipientCooldownMock).toHaveBeenCalledWith(
      "admin.orgs.invitations.resend",
      INVITATION_ID,
      expect.objectContaining({ betterAuthUserId: "ba-admin" }),
      expect.anything(),
    );
    expect(inviterStandingMock).not.toHaveBeenCalled();
    expect(regenerateMock).not.toHaveBeenCalled();
    expect(sendInvitationEmailMock).not.toHaveBeenCalled();
  });

  it("resend: a spent org budget refuses before the cooldown token is spent", async () => {
    accessGetter.mockResolvedValue(ORG_ADMIN(["admin.orgs.manage"]));
    selectFirst.mockResolvedValueOnce(ORG_ROW).mockResolvedValueOnce(PENDING_INVITATION);
    orgMailBudgetMock.mockResolvedValue(tooMany());
    const res = await resend();
    expect(res.status).toBe(429);
    expect(recipientCooldownMock).not.toHaveBeenCalled();
    expect(regenerateMock).not.toHaveBeenCalled();
    expect(sendInvitationEmailMock).not.toHaveBeenCalled();
  });

  it("resend: an unknown invitation 404s without touching either budget", async () => {
    accessGetter.mockResolvedValue(ORG_ADMIN(["admin.orgs.manage"]));
    selectFirst.mockResolvedValueOnce(ORG_ROW).mockResolvedValueOnce(undefined);
    expect((await resend()).status).toBe(404);
    expect(orgMailBudgetMock).not.toHaveBeenCalled();
    expect(recipientCooldownMock).not.toHaveBeenCalled();
  });
});

/**
 * F-104: both routes discarded what became of the email and answered, and
 * audited, success whatever happened. The accept link exists only in that
 * email, so an address the provider rejected left the admin reading "sent"
 * for an invitation nobody could accept. And a send that threw after the
 * invitation was written left it with no audit row.
 */
describe("F-104: the invitation routes report the email's delivery", () => {
  const create = () => createPOST(jsonReq(BASE, { email: "ada@example.com" }), listCtx());
  const resend = () => resendPOST(getReq(`${BASE}/${INVITATION_ID}/resend`), itemCtx());

  beforeEach(() => {
    accessGetter.mockResolvedValue(OK_ACCESS(["admin.orgs.manage"]));
  });

  it("create: a rejected email answers ok:false, and audits an error naming the outbox row", async () => {
    selectFirst.mockResolvedValueOnce(ORG_ROW).mockResolvedValueOnce(undefined);
    sendInvitationEmailMock.mockResolvedValue({ outboxId: "out-9", status: "failed" });

    const res = await create();

    // The invitation exists (201), but its link was not delivered.
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ ok: false, id: INVITATION_ID });
    expect(auditMock).toHaveBeenCalledTimes(1);
    expect(auditMock).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: "admin.organization.invitation_created",
        outcome: "error",
        reason: "email_rejected",
        metadata: expect.objectContaining({
          invitationId: INVITATION_ID,
          outboxId: "out-9",
          emailStatus: "failed",
        }),
      }),
    );
  });

  it("create: an email queued for retry still answers ok:true", async () => {
    selectFirst.mockResolvedValueOnce(ORG_ROW).mockResolvedValueOnce(undefined);
    sendInvitationEmailMock.mockResolvedValue({ outboxId: "out-2", status: "pending" });

    const res = await create();

    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ ok: true });
    expect(auditMock).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: "success",
        metadata: expect.objectContaining({ emailStatus: "pending" }),
      }),
    );
  });

  it("create: a send that throws after the insert still leaves the invitation's audit row", async () => {
    selectFirst.mockResolvedValueOnce(ORG_ROW).mockResolvedValueOnce(undefined);
    sendInvitationEmailMock.mockRejectedValue(new Error("outbox insert failed"));

    const res = await create();

    expect(res.status).toBe(500);
    expect(createInvitationMock).toHaveBeenCalledTimes(1);
    expect(auditMock).toHaveBeenCalledTimes(1);
    expect(auditMock).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: "admin.organization.invitation_created",
        outcome: "error",
        reason: "email_send_failed",
        metadata: expect.objectContaining({
          invitationId: INVITATION_ID,
          outboxId: null,
          emailStatus: null,
        }),
      }),
    );
  });

  it("resend: a rejected email answers ok:false, and audits an error naming the outbox row", async () => {
    selectFirst.mockResolvedValueOnce(ORG_ROW).mockResolvedValueOnce(PENDING_INVITATION);
    sendInvitationEmailMock.mockResolvedValue({ outboxId: "out-7", status: "failed" });

    const res = await resend();

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: false });
    expect(auditMock).toHaveBeenCalledTimes(1);
    expect(auditMock).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: "admin.organization.invitation_resent",
        outcome: "error",
        reason: "email_rejected",
        metadata: expect.objectContaining({
          invitationId: INVITATION_ID,
          outboxId: "out-7",
          emailStatus: "failed",
        }),
      }),
    );
  });

  it("resend: a delivered email answers ok:true and audits success", async () => {
    selectFirst.mockResolvedValueOnce(ORG_ROW).mockResolvedValueOnce(PENDING_INVITATION);

    const res = await resend();

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true });
    expect(auditMock).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: "admin.organization.invitation_resent",
        outcome: "success",
        metadata: expect.objectContaining({ outboxId: "out-1", emailStatus: "sent" }),
      }),
    );
  });

  it("resend: a send that throws after the rotation is audited before the 500", async () => {
    selectFirst.mockResolvedValueOnce(ORG_ROW).mockResolvedValueOnce(PENDING_INVITATION);
    sendInvitationEmailMock.mockRejectedValue(new Error("outbox insert failed"));

    const res = await resend();

    expect(res.status).toBe(500);
    expect(regenerateMock).toHaveBeenCalledTimes(1);
    expect(auditMock).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: "admin.organization.invitation_resent",
        outcome: "error",
        reason: "email_send_failed",
        metadata: expect.objectContaining({ invitationId: INVITATION_ID, emailStatus: null }),
      }),
    );
  });
});

/**
 * F-102: every invitation went out in English with an `/en/` link, whoever it
 * was for and whatever language the admin worked in. Both routes now ask
 * `adminMailLocale` about the INVITEE's address (not the admin's) in the
 * inviting org, with the request (its `Referer` names the admin's page) and
 * the admin's context, and
 * hand its answer to `sendInvitationEmail`, which writes the email and anchors
 * its link in it.
 */
describe("F-102: the invitation is written in the invitee's language", () => {
  const ADMIN_PAGE = `http://test.local/ja/app/administrator/organizations/${ORG_ID}`;
  const fromPage = <R extends NextRequest>(req: R): R => {
    req.headers.set("referer", ADMIN_PAGE);
    return req;
  };

  beforeEach(() => {
    accessGetter.mockResolvedValue(ORG_ADMIN(["admin.orgs.manage"]));
  });

  it("create: asks about the invitee's address and sends in the language it answers", async () => {
    selectFirst.mockResolvedValueOnce(ORG_ROW).mockResolvedValueOnce(undefined);
    mailLocaleMock.mockResolvedValue("uk");
    const req = fromPage(jsonReq(BASE, { email: "Ada@Example.com " }));
    expect((await createPOST(req, listCtx())).status).toBe(201);
    // For the inviting org, whose admins read the outbox row: an account
    // elsewhere must not show through it (the resolver confines the lookup).
    expect(mailLocaleMock).toHaveBeenCalledWith(
      "ada@example.com",
      ORG_ID,
      req,
      expect.objectContaining({ appUserId: "admin-app-user", preferredLocale: "en" }),
    );
    expect(sendInvitationEmailMock).toHaveBeenCalledWith(
      expect.objectContaining({ to: "ada@example.com", locale: "uk" }),
    );
  });

  it("resend: asks about the invitation's address and sends in the language it answers", async () => {
    selectFirst.mockResolvedValueOnce(ORG_ROW).mockResolvedValueOnce(PENDING_INVITATION);
    mailLocaleMock.mockResolvedValue("ja");
    const req = fromPage(getReq(`${BASE}/${INVITATION_ID}/resend`));
    expect((await resendPOST(req, itemCtx())).status).toBe(200);
    expect(mailLocaleMock).toHaveBeenCalledWith(
      "ada@example.com",
      ORG_ID,
      req,
      expect.objectContaining({ appUserId: "admin-app-user" }),
    );
    expect(sendInvitationEmailMock).toHaveBeenCalledWith(
      expect.objectContaining({ to: "ada@example.com", locale: "ja" }),
    );
  });

  it("create: resolves the language before anything is written, so a failed read leaves no invitation", async () => {
    selectFirst.mockResolvedValueOnce(ORG_ROW).mockResolvedValueOnce(undefined);
    mailLocaleMock.mockRejectedValue(new Error("db down"));
    const res = await createPOST(jsonReq(BASE, { email: "ada@example.com" }), listCtx());
    expect(res.status).toBe(500);
    expect(createInvitationMock).not.toHaveBeenCalled();
    expect(sendInvitationEmailMock).not.toHaveBeenCalled();
  });

  it("resend: resolves the language before the rotation, so a failed read keeps the current link", async () => {
    selectFirst.mockResolvedValueOnce(ORG_ROW).mockResolvedValueOnce(PENDING_INVITATION);
    mailLocaleMock.mockRejectedValue(new Error("db down"));
    const res = await resendPOST(getReq(`${BASE}/${INVITATION_ID}/resend`), itemCtx());
    expect(res.status).toBe(500);
    expect(regenerateMock).not.toHaveBeenCalled();
    expect(sendInvitationEmailMock).not.toHaveBeenCalled();
  });
});

describe("ADR-0003: no invitation carries a Voice operator role", () => {
  it("403 even for a SUPERADMIN cookie session, audited with the rule broken", async () => {
    accessGetter.mockResolvedValue(OK_ACCESS(["admin.orgs.manage"]));
    selectFirst
      .mockResolvedValueOnce(ORG_ROW) // org load
      .mockResolvedValueOnce({ id: ROLE_ID }) // role belongs to this org
      .mockResolvedValueOnce(undefined); // no active member
    executeMock.mockResolvedValue([{ key: "voice.ops.read", role_id: ROLE_ID }]);
    const res = await createPOST(
      jsonReq(BASE, { email: "ada@example.com", roleId: ROLE_ID }),
      listCtx(),
    );
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({
      error: "forbidden",
      reason: "voice_operator_role_in_invitation",
    });
    expect(createInvitationMock).not.toHaveBeenCalled();
    expect(auditMock).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: "admin.permission.conferral_denied",
        outcome: "denied",
        organizationId: ORG_ID,
        reason: "voice_operator_key_placement",
        metadata: {
          action: "invitation_create",
          roleId: ROLE_ID,
          problem: "voice_operator_role_in_invitation",
        },
      }),
    );
  });
});
