import { SiteHeader } from "@/components/layout/site-header";
import { SiteFooter } from "@/components/layout/site-footer";
import { getSiteSettingsCached } from "@/lib/site-settings";
import type { NavLink } from "@/lib/site-settings";
import { getGuardUser } from "@/lib/auth/guard";

export default async function MarketingLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const settings = await getSiteSettingsCached();
  const { user } = await getGuardUser();

  return (
    <>
      <SiteHeader navLinks={settings.nav_links as NavLink[]} isLoggedIn={Boolean(user)} signupOpen={settings.signup_open !== "off"} />
      {/* Skip-link target (the link itself is first in SiteHeader).
          A div, not <main>: pages render their own <main> landmarks. */}
      <div id="main-content" tabIndex={-1}>
        {children}
      </div>
      <SiteFooter
        footerLinks={settings.footer_links as Record<string, NavLink[]>}
        contactEmail={settings.contact_email as string}
      />
    </>
  );
}
