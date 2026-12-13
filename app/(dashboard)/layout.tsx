import Link from "next/link";
import { redirect } from "next/navigation";
import { getGuardUser } from "@/lib/auth/guard";
import { Logo } from "@/components/ui/logo";
import { AdminSidebarNav, type AdminNavGroup } from "@/components/layout/admin-sidebar-nav";
import { getFlags } from "@/lib/feature-flags";
import { TOOL_FLAG_KEYS, toolForPath } from "@/lib/features/registry";
import { LogoutButton } from "@/components/layout/logout-button";
import { MobileSidebarShell } from "@/components/layout/mobile-sidebar-shell";
import { NotificationBell, type Notification } from "@/components/layout/notification-bell";
import { isAuthPgEnabled, isDbReadsEnabled } from "@/lib/db/flag";
import { VerifyEmailBanner } from "@/components/layout/verify-email-banner";
import { GlobalSearch } from "@/components/search/global-search";
import { AdSlot } from "@/components/ads/ad-slot";
import { ToolFlagsProvider } from "@/components/dashboard/tool-flags";
import { UserHelpButton } from "@/components/dashboard/help-button";
import { USER_HELP } from "@/lib/help/user-help";

export const metadata = { robots: { index: false, follow: false } };

export default async function DashboardLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  // Batch 7: Supabase session while AUTH_PG is off, better-auth session
  // + PG profiles when on (lib/auth/guard.ts, lazy pg import).
  const { user } = await getGuardUser();

  if (!user) redirect("/login");

  // In AUTH_PG mode the proxy only checks cookie presence, so the
  // banned/suspended redirect the Supabase middleware used to do must
  // happen here. Flag off keeps the middleware behaviour untouched.
  if (isAuthPgEnabled() && (user.isBanned || user.isSuspended)) {
    redirect(`/suspended?reason=${user.isBanned ? "banned" : "suspended"}`);
  }

  const role = user.role;
  const canSell = role === "seller" || role === "both" || role === "admin";
  const canBuy = role === "buyer" || role === "both" || role === "admin";

  const FULL_NAV: AdminNavGroup[] = [
    {
      label: "Overview",
      href: "/dashboard",
      items: [
        { href: "/dashboard", label: "Overview" },
        ...(canSell ? [{ href: "/dashboard/analytics", label: "My analytics" }] : []),
      ],
    },
    {
      label: "Marketplace",
      items: [
        { href: "/browse", label: "Browse" },
        ...(canSell
          ? [
              { href: "/dashboard/sites", label: "My sites" },
              { href: "/dashboard/matches", label: "Exchange matches" },
            ]
          : []),
        ...(canBuy
          ? [
              { href: "/dashboard/scan-site", label: "Scan my site for links" },
              { href: "/dashboard/scan-site/history", label: "Scan history" },
              { href: "/dashboard/watchlist", label: "Watchlist" },
              { href: "/dashboard/saved-searches", label: "Saved searches" },
            ]
          : []),
      ],
    },
    {
      label: "SEO workspace",
      items: [
        { href: "/dashboard/projects", label: "Projects" },
        { href: "/dashboard/opportunities", label: "Opportunity Finder" },
        { href: "/dashboard/backlinks", label: "Backlink monitor" },
        { href: "/dashboard/content", label: "AI Content Studio" },
      ],
    },
    {
      label: "Link tools",
      items: [
        { href: "/dashboard/links", label: "Short links & QR" },
        { href: "/dashboard/bio", label: "Bio pages" },
        { href: "/dashboard/domains", label: "Custom domains" },
        { href: "/dashboard/api-keys", label: "API keys" },
      ],
    },
    {
      label: "Orders",
      items: [
        { href: "/dashboard/orders", label: "Orders" },
        { href: "/dashboard/inquiries", label: "Pre-sale inquiries" },
        { href: "/dashboard/press-releases", label: "Press releases" },
      ],
    },
    {
      label: "Account",
      items: [
        { href: "/dashboard/messages", label: "Messages" },
        { href: "/dashboard/support", label: "My tickets" },
        { href: "/dashboard/referrals", label: "Referrals" },
        { href: "/dashboard/billing", label: "Top up wallet" },
        { href: "/dashboard/wallet", label: "Wallet" },
      ],
    },
  ];

  // Migration Batch 6: notification bell first page from AdminBolt PG
  // behind DB_READS (lazy import so pg never loads when the flag is off);
  // on flag off/error the bell loads from Supabase itself as before.
  // Batch 9C: pgMode also switches the bell to 30s polling + PG
  // mark-read (no Supabase realtime in PG mode).
  const pgMode = isDbReadsEnabled();
  let initialNotifications: Notification[] | undefined;
  if (pgMode) {
    try {
      const { dbNotifications } = await import("@/lib/db/queries/dashboard");
      initialNotifications = await dbNotifications(user.id);
    } catch { /* bell loads via its first poll instead */ }
  }

  // Tools an admin switched off disappear for ordinary users (admins still see them, marked "(off)", so they can test).
  const toolFlags = await getFlags(TOOL_FLAG_KEYS);
  const isOff = (href: string) => {
    const hit = toolForPath(href);
    return !!hit && toolFlags[hit.tool.flagKey] === false;
  };
  const NAV: AdminNavGroup[] = FULL_NAV.map((g) => ({
    ...g,
    items: g.items
      .filter((it) => role === "admin" || !isOff(it.href))
      .map((it) => (role === "admin" && isOff(it.href) ? { ...it, label: `${it.label} (off)` } : it)),
  })).filter((g) => g.items.length > 0);

  const sidebarContent = (
    <>
      <Link href="/" className="mb-8 block">
        <Logo size={24} />
      </Link>
      <AdminSidebarNav groups={NAV} />
      <div className="mt-auto border-t border-line pt-4 text-xs text-muted">
        <AdSlot placement="dashboard_sidebar" />
        <Link href="/dashboard/profile" className="block hover:text-ink">
          {user.name ?? user.email}
        </Link>
        <div className="mb-3 mt-1 capitalize">{String(role)}</div>
        <div className="flex items-center gap-3">
          <Link href="/dashboard/profile" className="hover:text-ink">
            Profile
          </Link>
          <span>·</span>
          <LogoutButton />
        </div>
      </div>
    </>
  );

  return (
    <div className="flex min-h-screen flex-col md:flex-row">
      <MobileSidebarShell>{sidebarContent}</MobileSidebarShell>
      <main className="flex-1 bg-paper p-4 md:p-8">
        <div className="mb-4 flex items-center justify-between gap-4">
          <GlobalSearch browseHref="/dashboard/browse" className="max-w-sm min-w-0 flex-1" />
          <div className="flex shrink-0 items-center gap-2">
            <UserHelpButton entries={USER_HELP} />
            <NotificationBell userId={user.id} initialNotifications={initialNotifications} pgMode={pgMode} />
          </div>
        </div>
        {!user.emailVerified && user.email && <VerifyEmailBanner email={user.email} />}
        <ToolFlagsProvider flags={role === "admin" ? {} : toolFlags}>{children}</ToolFlagsProvider>
      </main>
    </div>
  );
}
