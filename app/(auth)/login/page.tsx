import type { Metadata } from "next";
import { LoginFormWithSuspense } from "@/components/auth/login-form";
import { getSiteSettingsCached } from "@/lib/site-settings";

export const metadata: Metadata = {
  title: "Log in",
  description: "Log in to your LinkLazy account.",
  robots: { index: false, follow: false },
};

export default async function LoginPage() {
  // Fail closed, exactly like /register: the Register link is only shown
  // while signup is explicitly open.
  const signupOpen = (await getSiteSettingsCached()).signup_open === "on";
  return <LoginFormWithSuspense signupOpen={signupOpen} />;
}
