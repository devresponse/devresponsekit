import type { NextRequest } from "next/server";
import { problemResponse, v1JsonResponse } from "@/lib/http/problem";
import { withV1Route } from "@/lib/http/route-handler.server";
import { isUuid } from "@/lib/uuid";
import { readVoiceOrganization } from "@/lib/voice/organization-lookup.server";
import { auditPlatformLookup, requirePlatformLookup } from "@/lib/voice/platform-lookup.server";

export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ id: string }> };

/**
 * GET /api/v1/organizations/[id]
 *
 * DevResponse Voice's organization lookup (ADR-0003; token spec rules 10 to
 * 13, schema `organization_response`). Only the platform client reads it: by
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
