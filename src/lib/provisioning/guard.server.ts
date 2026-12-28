import "server-only";
import type { NextRequest, NextResponse } from "next/server";
import { auditEvent } from "@/lib/audit.server";
import { resolveCallerDetailed, type ResolvedCaller } from "@/lib/api-auth/resolve-caller.server";
import { problemResponse } from "@/lib/http/problem";
import { getOrCreateRequestId } from "@/lib/http/request-id.server";
import { logPreAuthRefusal } from "@/lib/observability/pre-auth-refusal.server";
import { ORGANIZATION_PROVISION_SCOPE } from "@/lib/provisioning/scope";
import { platformCallerProblem } from "@/lib/voice/platform-lookup.server";

/**
 * The guard of `PUT /api/v1/organizations/{id}` (ADR-0005): a kit access token
 * minted from THE provisioning client, an active OAuth client with no
 * organization whose stored scopes are exactly
 * `platform.organizations.provision`. Not a cookie, not an API key, not a `*`
 * credential, not a super admin.
 */
export interface ProvisioningGrant {
  caller: ResolvedCaller;
  requestId: string;
  clientRowId: string;
}

export async function requireOrganizationProvisioning(
  request: NextRequest,
  organizationId: string,
): Promise<{ ok: true; grant: ProvisioningGrant } | { ok: false; response: NextResponse }> {
  const requestId = getOrCreateRequestId(request);
  const resolution = await resolveCallerDetailed(request, { allowOrganizationProvisioning: true });
  if (!resolution.ok) {
    // Before the caller is known: logged and counted, never audited (F-15).
    logPreAuthRefusal({
      eventType: "organization.provision.denied",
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
  const problem = await platformCallerProblem(caller, ORGANIZATION_PROVISION_SCOPE);
  if (problem || !credential) {
    await auditEvent({
      eventType: "organization.provisioned",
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
        detail: `Only the client holding exactly ${ORGANIZATION_PROVISION_SCOPE} may do this.`,
      }),
    };
  }
  return { ok: true, grant: { caller, requestId, clientRowId: credential.id } };
}
