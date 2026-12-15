import { Field } from "@/components/ui/field";
import { MaxPriceField } from "@/components/currency/max-price-field";
import { Button } from "@/components/ui/button";
import { SaveSearchButton } from "@/components/watchlist/save-search-button";
import { BulkOrderSelector } from "@/components/sites/bulk-order-selector";
import { Pagination } from "@/components/ui/pagination";
import { AdSlot } from "@/components/ads/ad-slot";
import { getGuardUser } from "@/lib/auth/guard";

const PAGE_SIZE = 12;

interface Filters {
  niche?: string;
  da_min?: string;
  da_max?: string;
  price_max?: string;
  link_type?: string;
  exchange_only?: string;
  page?: string;
  [key: string]: string | undefined;
}

export default async function BrowsePage({
  searchParams,
}: {
  searchParams: Promise<Filters>;
}) {
  const filters = await searchParams;
  const { user } = await getGuardUser();
  if (!user) return null;

  const currentPage = Math.max(1, Number(filters.page) || 1);

  // Batch B part 1: AdminBolt PG only (lazy import), no Supabase
  // fallback. dbDashboardBrowse applies the site-detail masking rule on
  // the server (real domain only for the owner, a non-banned admin, or
  // an active unlock), so the client selector never receives a domain
  // this viewer may not see, and sellers are always "Verified Seller".
  const { dbDashboardBrowse } = await import("@/lib/db/queries/dashboard");
  const { sites, totalCount, nicheCounts, tierByOwner, nameByOwner, ratingByOwner, visibleIds } =
    await dbDashboardBrowse(
      { id: user.id, role: user.role, isBanned: user.isBanned },
      {
        niche: filters.niche || undefined,
        daMin: filters.da_min ? Number(filters.da_min) : undefined,
        daMax: filters.da_max ? Number(filters.da_max) : undefined,
        priceMax: filters.price_max ? Number(filters.price_max) : undefined,
        linkType: filters.link_type || undefined,
        exchangeOnly: filters.exchange_only === "1",
        page: currentPage,
        pageSize: PAGE_SIZE,
      }
    );
  const nicheOptions = [...nicheCounts.entries()].sort((a, b) => b[1] - a[1]);
  const totalPages = Math.max(1, Math.ceil(totalCount / PAGE_SIZE));

  return (
    <div>
      <div className="mb-6 flex items-center justify-between">
        <h1 className="font-display text-2xl font-medium">Browse sites</h1>
      </div>

      <AdSlot placement="browse_top" />

      <form className="mb-6 grid grid-cols-2 gap-4 rounded-chip border border-line bg-white p-4 md:grid-cols-5">
        <div>
          <label htmlFor="niche" className="mb-1 block text-sm text-muted">
            Niche
          </label>
          <select
            id="niche"
            name="niche"
            defaultValue={filters.niche ?? ""}
            className="w-full rounded-chip border border-line px-3 py-2 text-sm outline-none focus:border-signal"
          >
            <option value="">Any niche</option>
            {nicheOptions.map(([n, count]) => (
              <option key={n} value={n}>
                {n} ({count})
              </option>
            ))}
          </select>
        </div>
        <Field id="da_min" name="da_min" type="number" label="DA min" defaultValue={filters.da_min} />
        <Field id="da_max" name="da_max" type="number" label="DA max" defaultValue={filters.da_max} />
        <MaxPriceField defaultValue={filters.price_max} />
        <div>
          <label htmlFor="link_type" className="mb-1 block text-sm text-muted">
            Link type
          </label>
          <select
            id="link_type"
            name="link_type"
            defaultValue={filters.link_type ?? ""}
            className="w-full rounded-chip border border-line px-3 py-2 text-sm"
          >
            <option value="">Any</option>
            <option value="dofollow">Dofollow</option>
            <option value="nofollow">Nofollow</option>
          </select>
        </div>
        <label className="col-span-2 flex items-center gap-2 text-sm md:col-span-1">
          <input type="checkbox" name="exchange_only" value="1" defaultChecked={filters.exchange_only === "1"} />
          Exchange only
        </label>
        <div className="col-span-2 flex items-end gap-2 md:col-span-1">
          <Button type="submit" className="w-full">Filter</Button>
        </div>
      </form>

      <div className="mb-6 flex items-center justify-between gap-3">
        <p className="text-sm text-muted">
          {totalCount} {totalCount === 1 ? "site" : "sites"} match your filters
          {totalPages > 1 && ` — page ${currentPage} of ${totalPages}`}
        </p>
        <SaveSearchButton filters={filters} />
      </div>

      <BulkOrderSelector
        sites={sites}
        tierByOwner={tierByOwner}
        nameByOwner={nameByOwner}
        ratingByOwner={ratingByOwner}
        currentUserId={user.id}
        unlockedIds={visibleIds}
      />

      <Pagination
        currentPage={currentPage}
        totalPages={totalPages}
        basePath="/dashboard/browse"
        params={filters}
      />
    </div>
  );
}
