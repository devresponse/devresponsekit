import type { NextRequest } from "next/server";
import { z } from "zod";
import { auditEvent } from "@/lib/audit.server";
import { enforceApiRateLimit } from "@/lib/api-auth/v1-guard.server";
import { problemResponse, v1JsonResponse } from "@/lib/http/problem";
import { withV1Route } from "@/lib/http/route-handler.server";
import { requireOrganizationProvisioning } from "@/lib/provisioning/guard.server";
import { provisionOrganization } from "@/lib/provisioning/organizations.server";
import { PROVISIONED_ROLE_KEYS } from "@/lib/provisioning/roles";
import { isUuid } from "@/lib/uuid";
import { readVoiceOrganization } from "@/lib/voice/organization-lookup.server";
import { auditPlatformLookup, requirePlatformLookup } from "@/lib/voice/platform-lookup.server";

export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ id: string }> };

/**
 * GET /api/v1/organizations/[id]
 *
 * DevResponse Voice's organization lookup (ADR-0003; token spec rules 12 to
 * 15, schema `organization_response`). Only the platform client reads it: by
 * ID, any organization, no listing. It answers the organization's name and
 * Voice status, and the three lists of people Voice emails, worked out from
 * permissions now. A deleted organization is 200 with status `deleted`, from
 * the kit's record of deletions; 404 is only for an ID the kit never had.
 * Every answer is audited as `voice.lookup`.
 */
export const GET = withV1Route(async function GET(request: NextRequest, ctx: RouteContext) {
  const { id } = await ctx.params;
  const guard = await requirePlatformLookup(request, "organization", id);
  if (!guard.ok) return guard.response;
  const { grant } = guard;

  // Not a UUID: an ID the kit never had.
  const organization = isUuid(id) ? await readVoiceOrganization(id) : null;
  await auditPlatformLookup(request, grant, {
    target: "organization",
    targetId: id,
    answer: organization?.status ?? "not_found",
    organizationId: organization && organization.status !== "deleted" ? organization.id : null,
  });
  if (!organization) {
    return problemResponse("not_found", 404, request, { requestId: grant.requestId });
  }
  return v1JsonResponse({ organization }, request, {
    requestId: grant.requestId,
    headers: { "Cache-Control": "no-store" },
  });
});

const provisionSchema = z
  .object({
    version: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    name: z.string().trim().min(1).max(200),
    status: z.enum(["active", "suspended", "archived"]),
    members: z
      .array(
        z
          .object({ userId: z.string().min(1).max(100), role: z.enum(PROVISIONED_ROLE_KEYS) })
          .strict(),
      )
      .max(1000)
      .refine((all) => new Set(all.map((m) => m.userId)).size === all.length, "duplicate"),
  })
  .strict();

/** One application changes many organizations, so this is wider than an administrator's limit. */
const PROVISION_LIMIT = { capacity: 600, refillPerSec: 10 };

/**
 * PUT /api/v1/organizations/[id]
 *
 * Makes an organization, or brings one that was made here to the given state
 * (ADR-0005). Only for the provisioning client, holding exactly
 * `platform.organizations.provision`. The caller chooses the ID and sends the
 * whole state: name, status and members with their roles. `version` grows with
 * every change; a version that is not newer than the applied one answers
 * `200` with `result: "unchanged"`. An ID that belongs to any other
 * organization, or to a deleted one, answers `409` and changes nothing.
 * Members without an account in the kit are left out and named in the answer.
 */
export const PUT = withV1Route(async function PUT(request: NextRequest, ctx: RouteContext) {
  const { id } = await ctx.params;
  const guard = await requireOrganizationProvisioning(request, id);
  if (!guard.ok) return guard.response;
  const { grant } = guard;
  const limited = enforceApiRateLimit(
    "api.organizations.provision",
    grant,
    request,
    PROVISION_LIMIT,
  );
  if (limited) return limited;

  const parsed = provisionSchema.safeParse(await request.json().catch(() => null));
  if (!isUuid(id) || !parsed.success) {
    return problemResponse("invalid_request", 400, request, { requestId: grant.requestId });
  }
  const state = parsed.data;
  const result = await provisionOrganization(id, state);
  const taken = result.outcome === "not_provisioned";
  if (result.outcome !== "unchanged") {
    await auditEvent({
      eventType: "organization.provisioned",
      outcome: taken ? "denied" : "success",
      actorBetterAuthUserId: grant.caller.betterAuthUserId,
      organizationId: taken ? null : id,
      reason: taken ? "not_provisioned" : null,
      request,
      requestId: grant.requestId,
      metadata: {
        organizationId: id,
        result: result.outcome,
        version: state.version,
        status: state.status,
        members: state.members,
        credential: `oauth_client:${grant.clientRowId}`,
      },
    });
  }
  if (taken) {
    return problemResponse("conflict", 409, request, {
      detail: "This ID belongs to an organization that was not made by this client.",
      extra: { reason: "not_provisioned" },
      requestId: grant.requestId,
    });
  }
  return v1JsonResponse(
    {
      result: result.outcome,
      unknownMembers: result.outcome === "unchanged" ? [] : result.unknownMembers,
    },
    request,
    {
      status: result.outcome === "created" ? 201 : 200,
      requestId: grant.requestId,
      headers: { "Cache-Control": "no-store" },
    },
  );
});
