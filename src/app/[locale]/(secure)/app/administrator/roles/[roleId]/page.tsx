import { notFound } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { checkAdminPermissionServer } from "@/lib/admin/permissions.server";
import { canAccessOrg } from "@/lib/admin/access-scope.server";
import { roleEtag } from "@/lib/admin/record-etag.server";
import { AdminError, loadRoleOrThrow } from "@/lib/admin/roles.server";
import { isUuid } from "@/lib/admin/user-target.server";
import { isPlanRole } from "@/lib/plans/plan-role";
import { Badge } from "@/components/ui/badge";
import { RoleDetailTabs } from "./_role-detail-tabs";

export const dynamic = "force-dynamic";

/**
 * /[locale]/app/administrator/roles/[roleId]
 *
 * Server entry for the role detail (docs/admin-manager.md §8.4).
 *
 * Loads the role + its permission keys via the shared
 * `loadRoleOrThrow` helper so the dual-list editor renders the
 * already-assigned set on first paint without a client round-trip.
 *
 * Tabs (rendered client-side):
 *   - Permissions — dual-list editor (one PATCH /permissions per save, F-38)
 *   - Members     — paginated grid of users carrying this role
 *   - Settings    — name/description editor (key is read-only)
 */
export default async function AdministratorRoleDetailPage({
  params,
}: {
  params: Promise<{ locale: string; roleId: string }>;
}) {
  const { locale, roleId } = await params;

  const guard = await checkAdminPermissionServer("admin.roles.read");
  if (guard === "denied" || guard === "unauthenticated") {
    notFound();
  }
  if (!isUuid(roleId)) {
    notFound();
  }

  let role;
  try {
    role = await loadRoleOrThrow(roleId);
  } catch (err) {
    if (err instanceof AdminError && err.code === "role_not_found") {
      notFound();
    }
    throw err;
  }

  // ADR-0001: confine an org admin to their org's roles; a global role is
  // SUPERADMIN-only. notFound() preserves existence indistinguishability.
  if (!canAccessOrg(guard.access, role.organization_id)) {
    notFound();
  }

  const t = await getTranslations({ locale, namespace: "administrator.roles" });

  // ADR-0006: a plan role is billing's, so nobody changes it here.
  const planRole = isPlanRole(role);
  const canUpdate = !planRole && guard.access.permissions.includes("admin.roles.update");
  // F-67: each member links to the user page, guarded on `admin.users.read`.
  const canReadUsers = guard.access.permissions.includes("admin.users.read");

  return (
    <section className="space-y-4 p-6">
      <div className="flex items-center justify-between gap-4">
        <div className="space-y-1">
          <h1 className="text-lg font-semibold">{role.name}</h1>
          <p className="text-muted-foreground text-sm">
            <code className="text-xs">{role.key}</code>
          </p>
          {planRole ? <p className="text-muted-foreground text-sm">{t("planRoleNote")}</p> : null}
        </div>
        <Badge variant="outline">
          {role.organization_id === null ? t("scope.global") : t("scope.org")}
        </Badge>
      </div>

      <RoleDetailTabs
        role={{
          id: role.id,
          organizationId: role.organization_id,
          key: role.key,
          name: role.name,
          description: role.description,
          permissionKeys: role.permissionKeys,
          memberCount: role.memberCount,
          etag: roleEtag(role),
        }}
        canUpdate={canUpdate}
        canReadUsers={canReadUsers}
      />
    </section>
  );
}
