import { getSiteSettings } from "@/lib/site-settings";
import { isAuthPgEnabled } from "@/lib/db/flag";
import { RegisterFormWithSuspense } from "@/components/auth/register-form";
import { SignupClosedNotice } from "@/components/auth/signup-closed-notice";

/**
 * Server wrapper — signup renders only when it is explicitly open.
 *
 * Batch A fail-safe: this used to be `signup_open !== "off"` over a
 * default of "on", so a missing settings row or a failed settings read
 * rendered the form. Now the page matches the server-side gate in
 * lib/auth/index.ts exactly — site_settings.signup_open must be "on" —
 * and AUTH_PG must be on, since the form registers through better-auth
 * and a PG account would be invisible to the Supabase guards. Either
 * check failing shows the closed notice; the better-auth user.create
 * hook independently rejects direct API sign-ups while closed.
 */
export default async function RegisterPage() {
  if (!isAuthPgEnabled()) return <SignupClosedNotice />;
  const settings = await getSiteSettings();
  if (settings.signup_open !== "on") return <SignupClosedNotice />;

  return <RegisterFormWithSuspense />;
}
