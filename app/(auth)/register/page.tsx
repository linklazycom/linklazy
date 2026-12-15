import type { Metadata } from "next";
import { getSiteSettings } from "@/lib/site-settings";
import { RegisterFormWithSuspense } from "@/components/auth/register-form";
import { SignupClosedNotice } from "@/components/auth/signup-closed-notice";

export const metadata: Metadata = {
  title: "Create your account",
  description: "Create a LinkLazy account to buy, sell, or exchange backlinks.",
  robots: { index: false, follow: false },
};


/**
 * Server wrapper — signup renders only when it is explicitly open.
 *
 * Batch A fail-safe: this used to be `signup_open !== "off"` over a
 * default of "on", so a missing settings row or a failed settings read
 * rendered the form. Now the page matches the server-side gate in
 * lib/auth/index.ts exactly — site_settings.signup_open must be "on" —
 * A missing DATABASE_URL also closes it. Either
 * check failing shows the closed notice; the better-auth user.create
 * hook independently rejects direct API sign-ups while closed.
 */
export default async function RegisterPage() {
  if (!process.env.DATABASE_URL) return <SignupClosedNotice />;
  const settings = await getSiteSettings();
  if (settings.signup_open !== "on") return <SignupClosedNotice />;

  return <RegisterFormWithSuspense />;
}
