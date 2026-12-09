import type { NextRequest } from "next/server";
import { z } from "zod";
import { db } from "@/db/database";
import { auditEvent } from "@/lib/audit.server";
import {
  requireApiPermission,
  enforceApiRateLimit,
  type ApiGrant,
} from "@/lib/api-auth/v1-guard.server";
import { createOauthClient, listOauthClients } from "@/lib/api-auth/oauth-clients.server";
import { IssuingCredentialRevokedError } from "@/lib/api-auth/issuance-fence.server";
import { normalizeScopes } from "@/lib/api-auth/scopes";
import { unissuableScopes } from "@/lib/api-auth/issuance";
import {
  actingOrganizationId,
  ownerOutranksActor,
  resolveOrgScope,
  userHasMembershipInOrg,
  userHoldsSuperuserGrant,
} from "@/lib/admin/access-scope.server";
import { offsetFor, parseListQueryStrict } from "@/lib/admin/list-query.server";
import { isUuid } from "@/lib/admin/user-target.server";
import { problemResponse, v1JsonResponse } from "@/lib/http/problem";
import { parseCredentialStatusParam, V1_CREDENTIAL_LIST } from "@/lib/api-auth/v1-list-contract";
import { withV1Route } from "@/lib/http/route-handler.server";
import {
  isPlatformClientConflict,
  platformClientProblem,
} from "@/lib/voice/platform-client.server";
import {
  PLATFORM_VOICE_LOOKUP_SCOPE,
  carriesPlatformLookupScope,
} from "@/lib/voice/platform-scope";

export const dynamic = "force-dynamic";

/**
 * GET /api/v1/admin/oauth-clients — list registrations (`admin.clients.read`).
 */
export const GET = withV1Route(async function GET(request: NextRequest) {
  const guard = await requireApiPermission(request, "admin.clients.read");
  if (!guard.ok) return guard.response;

  const sp = request.nextUrl.searchParams;
  // review #47 (sibling of the api-keys listing): same shared list-query
  // parser, so `page`/`pageSize` are integer-parsed and clamped instead of
  // reaching the SQL LIMIT/OFFSET as a fraction or an overflowed float.
  //
  // F-34: parsed strictly, as on the api-keys listing. A `sort`, `q` or
  // `filter[…]` (none of which this listing takes) and an unknown or repeated
  // `status` are 400s instead of being ignored, which listed every client.
  const parsed = parseListQueryStrict(sp, {
    allowedSortFields: V1_CREDENTIAL_LIST.sortFields,
    search: V1_CREDENTIAL_LIST.search,
    filters: V1_CREDENTIAL_LIST.filters,
    maxPageSize: 200,
    defaultPageSize: 25,
  });
  if (!parsed.ok) {
    return problemResponse("invalid_request", 400, request, {
      requestId: guard.grant.requestId,
      detail: parsed.detail,
    });
  }
  const { query } = parsed;
  const { page, pageSize } = query;
  const status = parseCredentialStatusParam(sp);
  if (!status.ok) {
    return problemResponse("invalid_request", 400, request, {
      requestId: guard.grant.requestId,
      detail: status.detail,
    });
  }

  // Org boundary (ADR-0001): org admin → their org only; superadmin → all.
  const scope = resolveOrgScope(guard.grant.caller.access);
  if (!scope) return v1JsonResponse({ items: [], page, pageSize, total: 0 }, request);

  const { items, total } = await listOauthClients({
    limit: pageSize,
    offset: offsetFor(query),
    status: status.status,
    organizationId: scope.kind === "org" ? scope.organizationId : undefined,
  });

  return v1JsonResponse({ items, page, pageSize, total }, request);
});

/**
 * POST /api/v1/admin/oauth-clients — register a machine identity
 * (`admin.clients.manage`). Returns the client secret ONCE.
 *
 * The client borrows `serviceAppUserId`'s authority intersected with
 * `scopes`; that service user must already exist (provision it via
 * `/api/v1/users` first). The admin may only grant scopes they themselves
 * hold (design §7), and may not register a client for a service principal that
 * OUTRANKS them — a superuser principal is refused to a non-superadmin actor
 * (MACHINE-2). The account-writing scopes are refused unless the service
 * principal is the caller themselves (F-01; see `src/lib/api-auth/issuance.ts`).
 */
const createSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    scopes: z.array(z.string().min(1).max(120)).max(64).default([]),
    serviceAppUserId: z.string().refine(isUuid, "invalid_uuid"),
    organizationId: z.string().refine(isUuid, "invalid_uuid").nullable().optional(),
  })
  .strict();

export const POST = withV1Route(async function POST(request: NextRequest) {
  const guard = await requireApiPermission(request, "admin.clients.manage");
  if (!guard.ok) return guard.response;
  const { grant } = guard;

  const limited = enforceApiRateLimit("api.admin.clients", grant, request);
  if (limited) return limited;

  let json: unknown;
  try {
    json = await request.json();
  } catch {
    return problemResponse("invalid_request", 400, request, { requestId: grant.requestId });
  }
  const parsed = createSchema.safeParse(json);
  if (!parsed.success) {
    return problemResponse("invalid_request", 400, request, { requestId: grant.requestId });
  }

  // ADR-0003 (token spec rule 10): DevResponse Voice's platform client takes
  // its own path. Its scope is outside the catalog, so the ordinary path below
  // would refuse it anyway; this one says why, and registers it only for a
  // super admin at a browser, alone, once.
  const platformClient = carriesPlatformLookupScope(normalizeScopes(parsed.data.scopes));
  if (platformClient) {
    const problem = await platformClientProblem(grant.caller, {
      scopes: normalizeScopes(parsed.data.scopes),
      serviceAppUserId: parsed.data.serviceAppUserId,
      organizationId: parsed.data.organizationId,
    });
    if (problem) return refusePlatformClient(request, grant, parsed.data, problem);
  }

  // The service principal must exist as an app user.
  const serviceUser = await db
    .selectFrom("app_users")
    .select(["id", "status"])
    .where("id", "=", parsed.data.serviceAppUserId)
    .executeTakeFirst();
  if (!serviceUser) {
    return problemResponse("invalid_request", 400, request, {
      detail: "serviceAppUserId does not reference an existing user.",
      requestId: grant.requestId,
    });
  }

  // Org boundary (ADR-0001). Org admin: the client is created in THEIR org
  // and the service principal must belong to it; the client-supplied
  // organizationId is ignored. Superadmin: may target any org.
  const scope = resolveOrgScope(grant.caller.access);
  if (!scope) {
    return problemResponse("forbidden", 403, request, { requestId: grant.requestId });
  }
  let organizationId: string | null;
  if (scope.kind === "org") {
    organizationId = scope.organizationId;
    const serviceInOrg = await userHasMembershipInOrg(
      parsed.data.serviceAppUserId,
      scope.organizationId,
    );
    if (!serviceInOrg) {
      return problemResponse("invalid_request", 400, request, {
        detail: "serviceAppUserId does not reference an existing user.",
        requestId: grant.requestId,
      });
    }
  } else {
    organizationId = parsed.data.organizationId ?? null;
    // F-63 (#95): checked like the service principal above. A well-formed id
    // naming no org (a deleted one, say) used to reach the insert and fail its
    // foreign key, a 500 instead of this 400.
    if (organizationId !== null) {
      const org = await db
        .selectFrom("app_organizations")
        .select(["id"])
        .where("id", "=", organizationId)
        .executeTakeFirst();
      if (!org) {
        return problemResponse("invalid_request", 400, request, {
          detail: "organizationId does not reference an existing organization.",
          requestId: grant.requestId,
        });
      }
    }
  }

  const scopes = normalizeScopes(parsed.data.scopes);
  // The platform client's scope is outside the catalog, so the issuance rule
  // would refuse it; `platformClientProblem` above held it to stricter terms.
  const ungrantable = platformClient
    ? []
    : unissuableScopes({
        issuer: {
          appUserId: grant.caller.access.appUserId,
          permissions: grant.caller.access.permissions,
          grantedScopes: grant.caller.grantedScopes,
          impersonatorId: grant.caller.impersonatorId,
        },
        ownerAppUserId: serviceUser.id,
        scopes,
      });
  if (ungrantable.length > 0) {
    return problemResponse("invalid_scope", 403, request, {
      detail: "You cannot grant scopes you do not hold.",
      extra: { ungrantableScopes: ungrantable },
      requestId: grant.requestId,
    });
  }

  // Service-principal REACH bound (MACHINE-2, layer 2) — the twin of the bound
  // on `POST /api/administrator/api-keys`. The registration above constrains
  // which SCOPE NAMES the client may carry, but the client BORROWS
  // `serviceAppUserId`'s identity, and a global superuser's identity reaches
  // every tenant. Without this, an org admin holding `admin.clients.manage`
  // could register a client against a superuser co-member using only scopes
  // they themselves hold, take the one-time `clientSecret`, exchange it at
  // `/api/v1/auth/token`, and administer the platform.
  //
  // Refused rather than silently narrowed: layer 1 caps the resulting tokens to
  // the client's bound org, so a caller who got a 201 here would receive a
  // credential that quietly does less than they asked for.
  //
  // The principal's rank is read with `userHoldsSuperuserGrant`, not
  // `userIsGlobalSuperuser` (F-09): a grant sleeping in a suspended org confers
  // no authority today, but it wakes when that org is reactivated, and the
  // client registered now would then authenticate as a platform superuser.
  if (
    ownerOutranksActor(
      await userHoldsSuperuserGrant(parsed.data.serviceAppUserId),
      grant.caller.access,
      grant.caller.grantedScopes,
    )
  ) {
    await auditEvent({
      eventType: "oauth_client.create_denied",
      outcome: "denied",
      actorBetterAuthUserId: grant.caller.betterAuthUserId,
      appUserId: parsed.data.serviceAppUserId,
      organizationId,
      reason: "service_principal_outranks_actor",
      request,
      requestId: grant.requestId,
      metadata: { scopes },
    });
    return problemResponse("forbidden", 403, request, {
      detail: "You cannot register a client for a service principal that outranks you.",
      requestId: grant.requestId,
    });
  }

  // F-10: behind the issuance fence. A password reset or set that revokes the
  // acting credential while this runs either revokes a client bound to that
  // account too or refuses the registration here.
  let created;
  try {
    created = await createOauthClient({
      name: parsed.data.name,
      scopes,
      organizationId,
      serviceAppUserId: parsed.data.serviceAppUserId,
      createdByAppUserId: grant.caller.access.appUserId ?? parsed.data.serviceAppUserId,
      issuedVia: grant.caller.source ?? null,
    });
  } catch (error) {
    if (platformClient && isPlatformClientConflict(error)) {
      // A concurrent registration won the unique index (0004).
      return refusePlatformClient(request, grant, parsed.data, "platform_client_exists");
    }
    if (!(error instanceof IssuingCredentialRevokedError)) throw error;
    await auditEvent({
      eventType: "oauth_client.create_denied",
      outcome: "denied",
      actorBetterAuthUserId: grant.caller.betterAuthUserId,
      appUserId: parsed.data.serviceAppUserId,
      organizationId,
      reason: "issuing_credential_revoked",
      request,
      requestId: grant.requestId,
      metadata: { callerKind: grant.caller.kind },
    });
    return problemResponse("credential_revoked", 401, request, {
      detail: "The credential this request authenticated with was revoked while it ran.",
      requestId: grant.requestId,
      headers: { "WWW-Authenticate": 'Bearer realm="devresponse-api", error="invalid_token"' },
    });
  }

  await auditEvent({
    eventType: "oauth_client.created",
    outcome: "success",
    actorBetterAuthUserId: grant.caller.betterAuthUserId,
    appUserId: parsed.data.serviceAppUserId,
    organizationId,
    request,
    requestId: grant.requestId,
    metadata: {
      clientRowId: created.id,
      clientId: created.client_id,
      scopes,
      ...(platformClient ? { platformClient: true } : {}),
    },
  });

  return v1JsonResponse(
    {
      id: created.id,
      clientId: created.client_id,
      name: created.name,
      scopes: created.scopes,
      // Shown ONCE.
      clientSecret: created.clientSecret,
    },
    request,
    { status: 201, requestId: grant.requestId },
  );
});

/**
 * Refuses a platform-client registration (ADR-0003;
 * `src/lib/voice/platform-client.server.ts`), audited with the rule broken.
 */
async function refusePlatformClient(
  request: NextRequest,
  grant: ApiGrant,
  input: z.infer<typeof createSchema>,
  reason: string,
) {
  await auditEvent({
    eventType: "oauth_client.create_denied",
    outcome: "denied",
    actorBetterAuthUserId: grant.caller.betterAuthUserId,
    appUserId: input.serviceAppUserId,
    organizationId: actingOrganizationId(grant.caller.access),
    reason,
    request,
    requestId: grant.requestId,
    metadata: { scopes: normalizeScopes(input.scopes), platformClient: true },
  });
  return reason === "platform_client_exists"
    ? problemResponse("conflict", 409, request, {
        detail: "An active platform client already exists; revoke it first.",
        extra: { reason },
        requestId: grant.requestId,
      })
    : problemResponse("forbidden", 403, request, {
        detail: `Only a super admin at a browser registers the platform client, holding only ${PLATFORM_VOICE_LOOKUP_SCOPE}, for themselves and no organization.`,
        extra: { reason },
        requestId: grant.requestId,
      });
}
