import { useTranslations } from "next-intl";
import { ResendVerificationForm } from "@/components/auth/resend-verification-form";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";

export interface VerifyEmailPanelProps {
  /** Locale used to build the post-verification destination. */
  locale: string;
  /** Whether the organization's sign-up policy has an administrator review new accounts. */
  needsApproval: boolean;
  /** The organization scope of the sign-up, carried on to the sign-in page. */
  org?: string;
  /** Sanitized destination of the sign-up, carried on to the sign-in page. */
  returnTo?: string;
  className?: string;
}

/**
 * VerifyEmailPanel
 *
 * Rendered by the localized `/verify-email` page immediately after an
 * email/password sign-up. Better Auth has already emailed the verification
 * link (`sendOnSignUp`); this is the "check your inbox" landing, with a resend
 * affordance for a lost or expired link. Like `PendingApprovalPanel`, it MUST
 * NOT render the secure shell or call any secure menu APIs.
 *
 * The verification link, once clicked, confirms the address and — because
 * `autoSignInAfterVerification` is off — lands the user on the localized
 * "email verified" confirmation page (`/{locale}/verify-email/confirmed`) with
 * an explicit "proceed to login" step, rather than dropping them onto a secure
 * page. The resend link below carries the same confirmation destination.
 */
export function VerifyEmailPanel({
  locale,
  needsApproval,
  org,
  returnTo,
  className,
}: VerifyEmailPanelProps) {
  const t = useTranslations("auth");
  const query = new URLSearchParams({
    ...(org ? { org } : {}),
    ...(returnTo ? { returnTo } : {}),
  }).toString();
  return (
    <Card className={`w-full ${className ?? ""}`.trim()}>
      <CardHeader>
        <CardTitle>{t("verifyEmailTitle")}</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        <Alert>
          <AlertTitle>{t("verifyEmailTitle")}</AlertTitle>
          <AlertDescription>
            {t(needsApproval ? "verifyEmailDescription" : "verifyEmailDescriptionNoReview")}
          </AlertDescription>
        </Alert>
        <p className="text-muted-foreground text-sm">{t("verifyEmailResendPrompt")}</p>
        <ResendVerificationForm
          callbackUrl={`/${locale}/verify-email/confirmed${query ? `?${query}` : ""}`}
        />
      </CardContent>
    </Card>
  );
}
