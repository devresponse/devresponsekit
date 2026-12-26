"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";

/**
 * Sends the person's decision and goes back to the app with the answer.
 *
 * The query string is passed on exactly as the provider signed it; the server
 * verifies the signature, so nothing here is trusted.
 */
export function ApprovalForm() {
  const t = useTranslations("auth.connect");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const decide = async (accept: boolean) => {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/account/connected-apps", {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ accept, query: window.location.search.slice(1) }),
      });
      const body = (await res.json().catch(() => null)) as { url?: string; error?: string } | null;
      if (res.ok && body?.url) {
        // Stays busy: the browser is leaving this page.
        window.location.assign(body.url);
        return;
      }
      setError(t(body?.error === "approval_expired" ? "expired" : "failed"));
    } catch {
      setError(t("failed"));
    }
    setBusy(false);
  };

  return (
    <div className="space-y-3">
      {error ? (
        <p className="text-destructive text-sm" role="alert">
          {error}
        </p>
      ) : null}
      <div className="flex flex-wrap gap-3">
        <Button className="flex-1" disabled={busy} onClick={() => decide(true)}>
          {t("approve")}
        </Button>
        <Button className="flex-1" variant="outline" disabled={busy} onClick={() => decide(false)}>
          {t("cancel")}
        </Button>
      </div>
    </div>
  );
}
