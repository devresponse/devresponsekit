import type { NextRequest } from "next/server";
import { z } from "zod";
import { auditEvent } from "@/lib/audit.server";
import { enforceApiRateLimit } from "@/lib/api-auth/v1-guard.server";
import { problemResponse, v1JsonResponse } from "@/lib/http/problem";
import { withV1Route } from "@/lib/http/route-handler.server";
import { setOrganizationPlan } from "@/lib/plans/organization-plan.server";
import { requireOrganizationPlans } from "@/lib/provisioning/guard.server";
import { isUuid } from "@/lib/uuid";

export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ id: string }> };

const count = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const planSchema = z
  .object({
    version: count,
    plan: z
      .object({
        key: z
          .string()
          .max(60)
          .regex(/^[a-z][a-z0-9-]*$/),
        version: count,
        name: z.string().trim().min(1).max(100),
        features: z.array(z.string().regex(/^[a-z][a-z0-9_]{0,59}$/)).max(100),
      })
      .strict(),
    endsAt: z.iso.datetime({ offset: true }).nullable(),
  })
  .strict();

/** Voice sends every organization's plan again after a restore, so this is as wide as provisioning. */
const PLAN_LIMIT = { capacity: 600, refillPerSec: 10 };

/**
 * PUT /api/v1/organizations/[id]/plan
 *
 * Says which plan an organization is on (ADR-0006). Only for Voice's billing,
 * whose client holds exactly `platform.plans.write`. The plan becomes a role
 * that the organization holds; a person's `voice.plan.*` keys count only while
 * that role holds them too. `version` grows with every change: one that is not
 * newer answers `200` with `result: "unchanged"` and the `version` the kit
 * holds, so a Voice restored from a backup learns that it is behind. Features
 * this kit has no permission for are left out and named. `404` when the kit
 * has no such organization.
 */
export const PUT = withV1Route(async function PUT(request: NextRequest, ctx: RouteContext) {
  const { id } = await ctx.params;
  const guard = await requireOrganizationPlans(request, id);
  if (!guard.ok) return guard.response;
  const { grant } = guard;
  const limited = enforceApiRateLimit("api.organizations.plan", grant, request, PLAN_LIMIT);
  if (limited) return limited;

  const parsed = planSchema.safeParse(await request.json().catch(() => null));
  if (!isUuid(id) || !parsed.success) {
    return problemResponse("invalid_request", 400, request, { requestId: grant.requestId });
  }
  const { version, plan, endsAt } = parsed.data;
  const result = await setOrganizationPlan(id, {
    version,
    plan,
    endsAt: endsAt === null ? null : new Date(endsAt),
  });
  if (result.outcome === "not_found") {
    return problemResponse("not_found", 404, request, { requestId: grant.requestId });
  }
  if (result.outcome === "applied") {
    await auditEvent({
      eventType: "organization.plan_set",
      outcome: "success",
      actorBetterAuthUserId: grant.caller.betterAuthUserId,
      organizationId: id,
      request,
      requestId: grant.requestId,
      metadata: {
        version,
        plan: `${plan.key} v${plan.version}`,
        features: plan.features,
        endsAt,
        credential: `oauth_client:${grant.clientRowId}`,
      },
    });
  }
  return v1JsonResponse(
    {
      result: result.outcome,
      version: result.version,
      unknownFeatures: result.outcome === "applied" ? result.unknownFeatures : [],
    },
    request,
    { requestId: grant.requestId, headers: { "Cache-Control": "no-store" } },
  );
});
