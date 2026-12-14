import { ResetPasswordFormWithSuspense } from "@/components/auth/reset-password-form";
import { PasswordResetUnavailable } from "@/components/auth/password-reset-unavailable";

/**
 * Migration Batch 5: landing page for the better-auth reset-email link
 * (redirectTo target; token arrives as ?token=…). AUTH_PG off =
 * graceful notice. flag.ts is pg-free, so no pg driver is loaded here.
 */
export default function ResetPasswordPage() {
  if (!process.env.DATABASE_URL) {
    return <PasswordResetUnavailable />;
  }
  return <ResetPasswordFormWithSuspense />;
}
