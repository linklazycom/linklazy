import { isAuthPgEnabled } from "@/lib/db/flag";
import { LoginFormWithSuspense } from "@/components/auth/login-form";

/**
 * Server wrapper (migration Batch 5) — AUTH_PG is a server-only env var,
 * so the flag is read here and passed to the client form, same pattern
 * as the register page. Flag off = existing Supabase login, unchanged.
 * flag.ts is pg-free, so this import never loads the pg driver.
 */
export default function LoginPage() {
  return <LoginFormWithSuspense authPg={isAuthPgEnabled()} />;
}
