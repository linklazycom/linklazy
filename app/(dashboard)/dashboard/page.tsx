import Link from "next/link";
import { MetricChip } from "@/components/ui/metric-chip";
import { Button } from "@/components/ui/button";
import { CommissionTierCard } from "@/components/dashboard/commission-tier-card";
import { startOfCurrentMonthISO } from "@/lib/commission";
import { getGuardUser } from "@/lib/auth/guard";

export default async function DashboardOverviewPage() {
  const { user } = await getGuardUser();
  if (!user) return null;

  // Batch B part 1: AdminBolt PG only (lazy import so the pg driver stays
  // out of the static bundle), no Supabase fallback. Identity is the
  // getGuardUser() session; every query is scoped to that user id in
  // lib/db/queries/dashboard.ts. Banned/suspended users never reach this
  // page — the dashboard layout redirects them to /suspended.
  const { dbDashboardProfile, dbDashboardOverview, dbDashboardOverviewSettings } =
    await import("@/lib/db/queries/dashboard");
  const [profile, stats, settings] = await Promise.all([
    dbDashboardProfile(user.id),
    dbDashboardOverview(user.id, startOfCurrentMonthISO()),
    dbDashboardOverviewSettings(),
  ]);
  const mySitesCount = stats.my_sites_count;
  const pendingSitesCount = stats.pending_sites_count;
  const activeOrdersCount = stats.active_orders_count;
  const needsActionCount = stats.needs_action_count;
  const watchlistCount = stats.watchlist_count;
  const unreadDisputesCount = stats.open_disputes_count;
  const monthOrders = stats.month_orders;

  const role = profile?.role ?? "buyer";
  const showWatchlist = role === "admin" || settings.watchlist_enabled !== false;
  const canSell = role === "seller" || role === "both" || role === "admin";
  const bdtPerUsd = canSell ? settings.bdt_per_usd : 125;

  const cumulativeThisMonth = monthOrders.reduce((sum, o) => sum + (o.price_amount ?? 0), 0);

  return (
    <div>
      <h1 className="mb-1 font-display text-2xl font-medium">
        Welcome back{profile?.full_name ? `, ${profile.full_name.split(" ")[0]}` : ""}
      </h1>
      <p className="mb-8 text-sm text-muted capitalize">{profile?.role ?? "buyer"} account</p>

      {canSell && (
        <div className="mb-6">
          <CommissionTierCard cumulativeThisMonthBdt={cumulativeThisMonth} bdtPerUsd={bdtPerUsd} />
        </div>
      )}

      <div className="mb-8 grid gap-4 sm:grid-cols-2 md:grid-cols-3">
        {canSell && (
          <div className="rounded-chip border border-line bg-white p-5">
            <p className="mb-1 text-xs text-muted">My sites</p>
            <p className="mb-3 font-display text-2xl font-medium">{mySitesCount ?? 0}</p>
            {!!pendingSitesCount && (
              <MetricChip label="Pending review" value={pendingSitesCount} tone="price" />
            )}
            <div className="mt-3">
              <Link href="/dashboard/sites" className="text-sm text-brand-violet underline">
                Manage sites
              </Link>
            </div>
          </div>
        )}

        <div className="rounded-chip border border-line bg-white p-5">
          <p className="mb-1 text-xs text-muted">Active orders</p>
          <p className="mb-3 font-display text-2xl font-medium">{activeOrdersCount ?? 0}</p>
          {!!needsActionCount && (
            <MetricChip label="Needs your delivery" value={needsActionCount} tone="price" />
          )}
          <div className="mt-3">
            <Link href="/dashboard/orders" className="text-sm text-brand-violet underline">
              View orders
            </Link>
          </div>
        </div>

        <div className="rounded-chip border border-line bg-white p-5">
          <p className="mb-1 text-xs text-muted">Wallet balance</p>
          <p className="mb-3 font-display text-2xl font-medium">৳{profile?.wallet_balance ?? 0}</p>
          <div className="mt-3">
            <Link href="/dashboard/wallet" className="text-sm text-brand-violet underline">
              Top up / manage
            </Link>
          </div>
        </div>

        {showWatchlist && <div className="rounded-chip border border-line bg-white p-5">
          <p className="mb-1 text-xs text-muted">Watchlist</p>
          <p className="mb-3 font-display text-2xl font-medium">{watchlistCount ?? 0}</p>
          <div className="mt-3">
            <Link href="/dashboard/watchlist" className="text-sm text-brand-violet underline">
              View watchlist
            </Link>
          </div>
        </div>}

        {!!unreadDisputesCount && (
          <div className="rounded-chip border border-amber/40 bg-amber-soft p-5">
            <p className="mb-1 text-xs text-muted">Open disputes</p>
            <p className="mb-3 font-display text-2xl font-medium text-amber">{unreadDisputesCount}</p>
            <div className="mt-3">
              <Link href="/dashboard/orders" className="text-sm underline">
                Review orders
              </Link>
            </div>
          </div>
        )}

        <div className="rounded-chip border border-dashed border-line bg-white p-5">
          <p className="mb-2 text-sm text-muted">Looking for links or exchanges?</p>
          <div className="flex flex-wrap gap-2">
            <Link href="/browse">
              <Button size="sm" variant="secondary">
                Browse sites
              </Button>
            </Link>
            {canSell && (
              <Link href="/dashboard/sites/new">
                <Button size="sm">List a site</Button>
              </Link>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
