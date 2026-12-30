import "server-only";
import type { NextRequest, NextResponse } from "next/server";
import { auditEvent } from "@/lib/audit.server";
import {
  resolveCallerDetailed,
  type ResolveCallerOptions,
  type ResolvedCaller,
} from "@/lib/api-auth/resolve-caller.server";
import { problemResponse } from "@/lib/http/problem";
import { getOrCreateRequestId } from "@/lib/http/request-id.server";
import { logPreAuthRefusal } from "@/lib/observability/pre-auth-refusal.server";
import {
  ORGANIZATION_PLAN_SCOPE,
  ORGANIZATION_PROVISION_SCOPE,
  type PlatformScope,
} from "@/lib/provisioning/scope";
import { platformCallerProblem } from "@/lib/voice/platform-lookup.server";

/**
 * The guard of the two calls with which a trusted application changes an
 * organization: a kit access token minted from THE client of that call, an
 * active OAuth client with no organization whose stored scopes are exactly the
 * call's scope. Not a cookie, not an API key, not a `*` credential, not a super
 * admin.
 */
export interface ProvisioningGrant {
  caller: ResolvedCaller;
  requestId: string;
  clientRowId: string;
}
type Guarded = { ok: true; grant: ProvisioningGrant } | { ok: false; response: NextResponse };

/** `PUT /api/v1/organizations/{id}` (ADR-0005). */
export async function requireOrganizationProvisioning(
  request: NextRequest,
  organizationId: string,
): Promise<Guarded> {
  return requireApplication(request, organizationId, {
    scope: ORGANIZATION_PROVISION_SCOPE,
    options: { allowOrganizationProvisioning: true },
    events: { granted: "organization.provisioned", refused: "organization.provision.denied" },
  });
}

/** `PUT /api/v1/organizations/{id}/plan` (ADR-0006). */
export async function requireOrganizationPlans(
  request: NextRequest,
  organizationId: string,
): Promise<Guarded> {
  return requireApplication(request, organizationId, {
    scope: ORGANIZATION_PLAN_SCOPE,
    options: { allowOrganizationPlans: true },
    events: { granted: "organization.plan_set", refused: "organization.plan.denied" },
  });
}

async function requireApplication(
  request: NextRequest,
  organizationId: string,
  call: {
    scope: PlatformScope;
    options: ResolveCallerOptions;
    /** `granted` is also the audit event of a refusal once the caller is known. */
    events: { granted: string; refused: string };
  },
): Promise<Guarded> {
  const requestId = getOrCreateRequestId(request);
  const resolution = await resolveCallerDetailed(request, call.options);
  if (!resolution.ok) {
    // Before the caller is known: logged and counted, never audited (F-15).
    logPreAuthRefusal({
      eventType: call.events.refused,
      outcome: "denied",
      reason: resolution.reason,
      request,
      requestId,
    });
    const realm = 'Bearer realm="devresponse-api"';
    return {
      ok: false,
      response: problemResponse("unauthorized", 401, request, {
        requestId,
        headers: {
          "WWW-Authenticate":
            resolution.reason === "no_credential" ? realm : `${realm}, error="invalid_token"`,
        },
      }),
    };
  }
  const { caller } = resolution;
  const credential = caller.jwt?.credential ?? null;
  const problem = await platformCallerProblem(caller, call.scope);
  if (problem || !credential) {
    await auditEvent({
      eventType: call.events.granted,
      outcome: "denied",
      actorBetterAuthUserId: caller.betterAuthUserId,
      reason: problem,
      request,
      requestId,
      metadata: {
        organizationId,
        callerKind: caller.kind,
        credential: credential ? `${credential.kind}:${credential.id}` : null,
      },
    });
    return {
      ok: false,
      response: problemResponse("forbidden", 403, request, {
        requestId,
        detail: `Only the client holding exactly ${call.scope} may do this.`,
      }),
    };
  }
  return { ok: true, grant: { caller, requestId, clientRowId: credential.id } };
}
