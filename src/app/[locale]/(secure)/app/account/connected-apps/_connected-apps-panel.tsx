"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useAppFormatter } from "@/components/i18n/format-preferences";
import { Button } from "@/components/ui/button";
import { useDialogs } from "@/components/ui/dialog-manager";

export interface ConnectedAppRow {
  id: string;
  name: string;
  host: string;
  approvedAt: string;
  services: string[];
  permissions: string[];
}

/**
 * The person's connected apps. The page reads the list on the server, so after
 * a disconnect this asks for the page again instead of keeping its own copy.
 */
export function ConnectedAppsPanel({ apps }: { apps: ConnectedAppRow[] }) {
  const t = useTranslations("account.connectedApps");
  const dialogs = useDialogs();
  const format = useAppFormatter();
  const router = useRouter();
  const [refreshing, startRefresh] = useTransition();
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const busy = sending || refreshing;

  const disconnect = async (app: ConnectedAppRow) => {
    const ok = await dialogs.confirm({
      title: t("confirmTitle", { app: app.name }),
      description: t("confirmBody"),
      destructive: true,
    });
    if (!ok) return;
    setSending(true);
    setError(null);
    try {
      const res = await fetch(`/api/account/connected-apps/${encodeURIComponent(app.id)}`, {
        method: "DELETE",
        credentials: "same-origin",
      });
      // 404: it was already ended elsewhere, which is what they wanted.
      if (!res.ok && res.status !== 404) setError(t("disconnectError"));
      else startRefresh(() => router.refresh());
    } catch {
      setError(t("disconnectError"));
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="space-y-3">
      {error ? (
        <p className="text-destructive text-sm" role="alert">
          {error}
        </p>
      ) : null}
      {apps.length === 0 ? (
        <p className="text-muted-foreground text-sm">{t("empty")}</p>
      ) : (
        <ul className="divide-y rounded-md border text-sm">
          {apps.map((app) => (
            <li key={app.id} className="flex flex-wrap items-start justify-between gap-3 p-3">
              <div className="min-w-0 flex-1 space-y-1">
                <p className="font-medium break-words">{app.name}</p>
                <p className="text-muted-foreground text-xs break-all">
                  {[app.host, ...app.services].join(" · ")}
                </p>
                {app.permissions.length > 0 ? (
                  <ul className="list-disc pl-5">
                    {app.permissions.map((permission) => (
                      <li key={permission}>{permission}</li>
                    ))}
                  </ul>
                ) : null}
                <p className="text-muted-foreground text-xs">
                  {t("approved", { value: format.dateTime(app.approvedAt) })}
                </p>
              </div>
              <Button
                size="sm"
                variant="outline"
                className="shrink-0"
                disabled={busy}
                aria-label={t("disconnectNamed", { app: app.name })}
                onClick={() => disconnect(app)}
              >
                {t("disconnect")}
              </Button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
