import Link from "next/link";
import type { Metadata } from "next";
import { SlidersHorizontal, ShieldCheck, SearchX } from "lucide-react";
import { getGuardUser } from "@/lib/auth/guard";
import { Field } from "@/components/ui/field";
import { MaxPriceField } from "@/components/currency/max-price-field";
import { Button } from "@/components/ui/button";
import { SiteCard, type SiteCardData } from "@/components/sites/site-card";
import { Pagination } from "@/components/ui/pagination";
import { AdSlot } from "@/components/ads/ad-slot";
import { getApprovedListingCounts } from "@/lib/listing-counts";
import { dbBrowseSites, dbSellerCards, dbSellerRatings } from "@/lib/db/queries/browse";
import { dbVisibleDomains } from "@/lib/db/queries/g-core";
import { METRIC_MAX, METRIC_MIN, parseBrowseSort, parseClampedParam, PRICE_FILTER_MAX } from "@/lib/browse-filters";

const PAGE_SIZE = 12;

export const metadata: Metadata = {
  alternates: { canonical: "/browse" },
  title: "Browse Sites",
  description: "Browse verified sites available for backlink exchange or paid placement, with transparent metrics.",
};

interface Filters {
  niche?: string;
  da_min?: string;
  da_max?: string;
  dr_min?: string;
  dr_max?: string;
  sort?: string;
  price_max?: string;
  link_type?: string;
  exchange_only?: string;
  page?: string;
  [key: string]: string | undefined;
}

export default async function PublicBrowsePage({
  searchParams,
}: {
  searchParams: Promise<Filters>;
}) {
  const filters = await searchParams;
  const { user } = await getGuardUser();

  const { nicheCounts } = await getApprovedListingCounts();
  const nicheOptions = [...nicheCounts.entries()].sort((a, b) => b[1] - a[1]);

  const currentPage = Math.max(1, Number(filters.page) || 1);

  // Batch G: PostgreSQL only. Approved listings with masked domains and
  // "Verified Seller" bylines (lib/db/queries/browse.ts); the real domain
  // is revealed per listing only to its owner, a non-banned admin, or a
  // viewer with an active PPV / legacy quota unlock (g-core.ts). This
  // closes the Batch A gap where the PG path masked even unlocked
  // listings, because the unlock check still ran on the legacy client.
  const { sites: rows, totalCount } = await dbBrowseSites({
    niche: filters.niche || undefined,
    // Visitor-controlled query string: non-numbers dropped, metrics
    // clamped to their 0-100 scale (lib/browse-filters.ts). No sort
    // parameter keeps the long-standing default ranking.
    daMin: parseClampedParam(filters.da_min, METRIC_MIN, METRIC_MAX),
    daMax: parseClampedParam(filters.da_max, METRIC_MIN, METRIC_MAX),
    drMin: parseClampedParam(filters.dr_min, METRIC_MIN, METRIC_MAX),
    drMax: parseClampedParam(filters.dr_max, METRIC_MIN, METRIC_MAX),
    priceMax: parseClampedParam(filters.price_max, 0, PRICE_FILTER_MAX),
    sort: parseBrowseSort(filters.sort),
    linkType: filters.link_type || undefined,
    exchangeOnly: filters.exchange_only === "1",
    page: currentPage,
    pageSize: PAGE_SIZE,
  });
  const sites = rows as SiteCardData[];
  const ownerIds = [...new Set(sites.map((site) => site.owner_id))];
  const [sellerProfiles, ratingByOwner, visibleDomains] = await Promise.all([
    dbSellerCards(ownerIds),
    dbSellerRatings(ownerIds),
    dbVisibleDomains(user, sites),
  ]);
  const totalPages = Math.max(1, Math.ceil((totalCount ?? 0) / PAGE_SIZE));
  const tierByOwner = new Map(sellerProfiles.map((p) => [p.id, p.seller_tier]));
  const nameByOwner = new Map(sellerProfiles.map((p) => [p.id, p.display_name]));

  return (
    <main className="relative">
      {/* Soft brand-gradient wash behind the header, matching the homepage's
          visual language without repeating its full hero treatment. */}
      <div className="pointer-events-none absolute inset-x-0 top-0 -z-10 h-64 overflow-hidden">
        <div
          className="absolute -top-24 left-1/4 h-[320px] w-[320px] rounded-full opacity-[0.10] blur-3xl"
          style={{ background: "#2C75FC" }}
        />
        <div
          className="absolute -top-16 right-1/4 h-[280px] w-[280px] rounded-full opacity-[0.10] blur-3xl"
          style={{ background: "#B23CFC" }}
        />
      </div>

      <div className="mx-auto max-w-6xl px-6 py-12">
        <AdSlot placement="browse_top" />

        <div className="mb-8 flex flex-wrap items-start justify-between gap-4">
          <div>
            <p className="mb-2 inline-flex items-center gap-1.5 rounded-full border border-brand-violet/20 bg-brand-soft px-3 py-1 font-mono text-xs uppercase tracking-widest text-brand-violet">
              <ShieldCheck className="h-3.5 w-3.5" />
              Verified listings
            </p>
            <h1 className="font-display text-3xl font-medium tracking-tight">Browse sites</h1>
            <p className="mt-1.5 max-w-md text-sm text-muted">
              Metrics are visible to everyone. Unlock a listing to see the
              site and place an order.
            </p>
          </div>
          {!user && (
            <Link href="/login?next=/browse">
              <Button size="sm">Log in to unlock</Button>
            </Link>
          )}
        </div>

        <form className="relative mb-8 grid grid-cols-2 gap-4 overflow-hidden rounded-chip border border-line bg-white p-5 shadow-sm md:grid-cols-5">
          <div className="absolute inset-x-0 top-0 h-1 bg-brand-gradient" />
          <div className="col-span-2 mb-1 flex items-center gap-1.5 text-xs font-medium text-muted md:col-span-5">
            <SlidersHorizontal className="h-3.5 w-3.5" />
            Filter listings
          </div>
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
          <Field id="da_min" name="da_min" type="number" min={0} max={100} label="DA min" defaultValue={filters.da_min} />
          <Field id="da_max" name="da_max" type="number" min={0} max={100} label="DA max" defaultValue={filters.da_max} />
          <Field id="dr_min" name="dr_min" type="number" min={0} max={100} label="DR min" defaultValue={filters.dr_min} />
          <Field id="dr_max" name="dr_max" type="number" min={0} max={100} label="DR max" defaultValue={filters.dr_max} />
          <div>
            <label htmlFor="sort" className="mb-1 block text-sm text-muted">
              Sort by
            </label>
            <select
              id="sort"
              name="sort"
              defaultValue={parseBrowseSort(filters.sort) ?? ""}
              className="w-full rounded-chip border border-line px-3 py-2 text-sm outline-none focus:border-signal"
            >
              <option value="">Recommended</option>
              <option value="dr">DR, high to low</option>
              <option value="da">DA, high to low</option>
              <option value="traffic">Traffic, high to low</option>
              <option value="price_asc">Price, low to high</option>
              <option value="price_desc">Price, high to low</option>
              <option value="newest">Newest first</option>
            </select>
          </div>
          <MaxPriceField defaultValue={filters.price_max} />
          <div>
            <label htmlFor="link_type" className="mb-1 block text-sm text-muted">
              Link type
            </label>
            <select
              id="link_type"
              name="link_type"
              defaultValue={filters.link_type ?? ""}
              className="w-full rounded-chip border border-line px-3 py-2 text-sm outline-none focus:border-signal"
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
          <div className="col-span-2 flex items-end md:col-span-1">
            <Button type="submit" className="w-full">Filter</Button>
          </div>
        </form>

        <p className="mb-4 text-xs text-muted">
          About these metrics: DR filtering and sorting use the Ahrefs-verified rating when we have
          one (marked Verified on the card), otherwise the seller-reported number. DA and traffic
          are seller-reported and not independently verified by LinkLazy. Featured listings stay
          first in every sort.
        </p>

        {totalCount != null && totalCount > 0 && (
          <p className="mb-4 text-sm text-muted">
            {totalCount} {totalCount === 1 ? "site matches" : "sites match"} your filters
            {totalPages > 1 && ` — page ${currentPage} of ${totalPages}`}
          </p>
        )}

        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {sites?.map((site) => {
            const unlocked = visibleDomains.has(site.id);
            return (
              <SiteCard
                key={site.id}
                site={site}
                href={`/browse/${site.id}`}
                sellerTier={tierByOwner.get(site.owner_id) ?? null}
                sellerName={nameByOwner.get(site.owner_id)}
                sellerRating={ratingByOwner.get(site.owner_id) ?? null}
                sellerHref={`/profile/${site.owner_id}`}
                displayDomain={visibleDomains.get(site.id) ?? site.domain}
                ctaLabel={unlocked ? "View details" : "View Site"}
              />
            );
          })}
        </div>

        <Pagination currentPage={currentPage} totalPages={totalPages} basePath="/browse" params={filters} />

        {!sites?.length && (
          <div className="flex flex-col items-center justify-center gap-3 rounded-chip border border-dashed border-line bg-paper px-6 py-16 text-center">
            <div className="flex h-12 w-12 items-center justify-center rounded-full bg-white shadow-sm">
              <SearchX className="h-6 w-6 text-muted" />
            </div>
            <div>
              <p className="font-display text-base font-medium text-ink">No sites match these filters</p>
              <p className="mt-1 text-sm text-muted">Try widening your DA/DR range or clearing the niche filter.</p>
            </div>
          </div>
        )}
      </div>
    </main>
  );
}
