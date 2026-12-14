import Link from "next/link";
import { MetricChip } from "@/components/ui/metric-chip";
import { getGuardUser } from "@/lib/auth/guard";

export default async function WatchlistPage() {
  const { user } = await getGuardUser();
  if (!user) return null;

  // Batch B part 1: the caller's own watchlist from AdminBolt PG (lazy
  // import), no Supabase fallback. dbDashboardWatchlist scopes watch
  // rows by user_id, shows a listing only when approved / own /
  // non-banned-admin view, and masks its domain unless the viewer is
  // the owner, a non-banned admin, or holds an active unlock. The
  // watchlist write route is Batch A and is not touched here.
  const { dbDashboardWatchlist } = await import("@/lib/db/queries/dashboard");
  const watched = await dbDashboardWatchlist({
    id: user.id,
    role: user.role,
    isBanned: user.isBanned,
  });

  return (
    <div>
      <h1 className="mb-6 font-display text-2xl font-medium">Watchlist</h1>

      <div className="space-y-3">
        {watched.map((w) => {
          const site = w.site;
          if (!site) return null;
          return (
            <Link
              key={w.site_id}
              href={`/dashboard/browse/${site.id}`}
              className="block rounded-chip border border-line bg-white p-4 hover:border-ink"
            >
              <div className="mb-2 flex items-center justify-between">
                <span className="font-medium">{site.domain}</span>
                {site.status !== "approved" && (
                  <MetricChip label="Status" value={site.status} />
                )}
              </div>
              <div className="flex flex-wrap gap-2">
                <MetricChip label="Niche" value={site.niche} />
                {site.da != null && <MetricChip label="DA" value={site.da} />}
                {site.dr != null && <MetricChip label="DR" value={site.dr} />}
                {site.organic_traffic != null && (
                  <MetricChip label="Traffic" value={`${site.organic_traffic}/mo`} />
                )}
                {site.price_amount != null && (
                  <MetricChip label="Price" value={site.price_amount} tone="price" />
                )}
              </div>
            </Link>
          );
        })}
        {!watched.length && (
          <p className="text-muted">
            Nothing saved yet. Tap &quot;Watch&quot; on any listing while
            browsing to keep track of it here.
          </p>
        )}
      </div>
    </div>
  );
}
