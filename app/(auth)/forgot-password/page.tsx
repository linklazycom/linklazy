import { isAuthPgEnabled } from "@/lib/db/flag";
import { ForgotPasswordForm } from "@/components/auth/forgot-password-form";
import { PasswordResetUnavailable } from "@/components/auth/password-reset-unavailable";

/**
 * Migration Batch 5: better-auth password-reset request page.
 * AUTH_PG off = graceful notice (no legacy Supabase reset flow exists).
 * flag.ts is pg-free, so this import never loads the pg driver.
 */
export default function ForgotPasswordPage() {
  if (!isAuthPgEnabled()) {
    return <PasswordResetUnavailable />;
  }
  return <ForgotPasswordForm />;
}
