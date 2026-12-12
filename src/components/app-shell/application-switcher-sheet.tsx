"use client";

import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { LayoutGrid } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from "@/components/ui/sheet";
import { AppSwitcherSkeleton } from "@/components/app-shell/navigation-menu-skeleton";
import {
  fetchApplicationsMenu,
  NavigationApiError,
} from "@/components/navigation/navigation-api-client";
import type { EnterpriseApplicationMenuItem } from "@/components/navigation/menu-types";

export interface ApplicationSwitcherSheetProps {
  locale: string;
  /**
   * The Administrator console's localized href, present only for a caller the
   * console admits. The secure layout decides that server-side with
   * `canAccessAdminConsole` and passes this string alone: never the grant
   * list, never a function (NAVK).
   */
  adminConsoleHref?: string;
}

/**
 * ApplicationSwitcherSheet
 *
 * Lives in the `TopShellBar` and triggers a sheet that loads
 * `/api/navigation/applications` lazily on open. Items render as plain
 * anchors pointing at `/api/sso/launch?...` so the browser performs the
 * cross-subdomain redirect through the secure handoff route — the client
 * never receives a long-lived token.
 *
 * With `adminConsoleHref`, an "Administration Console" entry comes first,
 * outside the fetched list: the server already decided it, so it shows at
 * once, whether the list is loading, failed or empty (NAVK).
 *
 * Loading and failure states use the skeleton + retry pattern required
 * by §25.
 */
export function ApplicationSwitcherSheet({
  locale,
  adminConsoleHref,
}: ApplicationSwitcherSheetProps) {
  const t = useTranslations("shell");
  const tCommon = useTranslations("common");
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<EnterpriseApplicationMenuItem[] | null>(null);
  const [errorStatus, setErrorStatus] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);

  // The loading/error resets live in the open + retry handlers (events
  // may set state synchronously; effects must not), so the effect only
  // performs the fetch and commits results asynchronously.
  useEffect(() => {
    if (!open) return;
    let cancelled = false;

    fetchApplicationsMenu(locale)
      .then((res) => {
        if (cancelled) return;
        setItems(res.items);
        setErrorStatus(null);
        setLoading(false);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        if (error instanceof NavigationApiError) {
          setErrorStatus(error.status);
        } else {
          setErrorStatus(500);
        }
        setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [open, locale, reloadKey]);

  return (
    <Sheet
      open={open}
      onOpenChange={(next) => {
        if (next) {
          setLoading(true);
          setErrorStatus(null);
        }
        setOpen(next);
      }}
    >
      <SheetTrigger asChild>
        {/*
          The name comes from the content, not an aria-label: WCAG 2.5.3
          (Label in Name, axe 4.14's label-content-name-mismatch) wants the
          visible "Applications" in it, so speech users can say what they see.
          The action follows for screen readers only.
        */}
        <Button type="button" variant="outline" size="sm">
          <LayoutGrid className="mr-2 h-4 w-4" aria-hidden="true" />
          {t("applications")}
          <span className="sr-only">: {t("switchApplication")}</span>
        </Button>
      </SheetTrigger>

      <SheetContent side="right" closeLabel={tCommon("closeMenu")}>
        <SheetHeader>
          <SheetTitle>{t("switchApplication")}</SheetTitle>
          <SheetDescription>{t("applications")}</SheetDescription>
        </SheetHeader>

        {adminConsoleHref ? (
          <ul className="flex flex-col gap-1" role="list">
            <li>
              {/*
                Plain <a>, like the entries below: the href already carries
                the locale, which next-intl's Link would prefix again. The
                click closes the sheet rather than leave it open over the
                page while the console loads, or after a new-tab click.
              */}
              <a
                href={adminConsoleHref}
                className="hover:bg-muted focus-visible:ring-ring block rounded-md p-2 text-sm focus-visible:ring-2 focus-visible:outline-none"
                onClick={() => setOpen(false)}
              >
                <span className="font-medium">{t("administrationConsole")}</span>
                <span className="text-muted-foreground block text-xs">
                  {t("administrationConsoleDescription")}
                </span>
              </a>
            </li>
          </ul>
        ) : null}

        {loading || items === null ? (
          errorStatus ? (
            <div className="space-y-2">
              {/* F-118: announced, since the list fails after the sheet opened. */}
              <p className="text-destructive text-sm" role="alert">
                {errorStatus === 401 || errorStatus === 403
                  ? t("unauthorized")
                  : tCommon("unexpectedError")}
              </p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  setLoading(true);
                  setErrorStatus(null);
                  setReloadKey((k) => k + 1);
                }}
              >
                {tCommon("retry")}
              </Button>
            </div>
          ) : (
            <AppSwitcherSkeleton />
          )
        ) : items.length === 0 ? (
          <p className="text-muted-foreground text-sm">{t("noApplications")}</p>
        ) : (
          <ul className="flex flex-col gap-1" role="list">
            {items.map((item) => (
              <li key={item.id}>
                {/*
                  Plain <a> on purpose: SSO launch is an API route. Using
                  next-intl Link would prepend a locale and break the
                  signed redirect.
                */}
                <a
                  href={item.ssoLaunchUrl}
                  className="hover:bg-muted focus-visible:ring-ring block rounded-md p-2 text-sm focus-visible:ring-2 focus-visible:outline-none"
                  data-status={item.status}
                  rel="nofollow noreferrer"
                >
                  <span className="font-medium">{item.label}</span>
                  {item.description ? (
                    <span className="text-muted-foreground block text-xs">{item.description}</span>
                  ) : null}
                </a>
              </li>
            ))}
          </ul>
        )}
      </SheetContent>
    </Sheet>
  );
}
