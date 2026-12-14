import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { getGuardUser } from "@/lib/auth/guard";
import { MetricChip } from "@/components/ui/metric-chip";
import { SellerTierBadge } from "@/components/reviews/seller-tier-badge";
import { TrustBadges } from "@/components/reviews/trust-badges";
import { ReviewsList } from "@/components/reviews/reviews-list";
import { FormattedText } from "@/components/ui/formatted-text";
import { ProfileAvatar } from "@/components/profile/profile-avatar";
import { SiteCard } from "@/components/sites/site-card";
import { Pagination } from "@/components/blog/pagination";
import { dbPublicProfile, dbSellerApprovedSites } from "@/lib/db/queries/g-core";

const SITES_PER_PAGE = 10;

async function getSellerSites(id: string, page: number) {
  const { user } = await getGuardUser();
  // Batch G: PostgreSQL only. Approved listings, domains masked in the
  // query layer; visibleDomains carries the real domain only for
  // listings this viewer may identify — the owner, a non-banned admin,
  // or an active PPV / legacy quota unlock. (The legacy read here only
  // checked the quota leg, so a wallet-unlocked listing showed as
  // locked again on the seller's profile.)
  const { sites, visibleDomains, totalCount } = await dbSellerApprovedSites(
    id,
    user,
    page,
    SITES_PER_PAGE
  );
  return {
    sites,
    visibleDomains,
    totalPages: Math.max(1, Math.ceil(totalCount / SITES_PER_PAGE)),
  };
}

// The real seller name / avatar are never selected (g-core.ts): this page
// always shows "Verified Seller" with no avatar. A malformed or missing
// id is null, so the page answers 404 either way.
const getProfile = dbPublicProfile;

export async function generateMetadata({
  params,
}: {
  params: Promise<{ id: string }>;
}): Promise<Metadata> {
  const { id } = await params;
  const data = await getProfile(id);
  if (!data) return { title: "Profile not found — LinkLazy" };

  const name = "Verified Seller";
  return {
    title: `${name} — LinkLazy`,
    description: data.profile.bio?.slice(0, 160) || `${name}'s profile on LinkLazy.`,
    alternates: { canonical: `/profile/${id}` },
  };
}

export default async function PublicProfilePage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ page?: string }>;
}) {
  const { id } = await params;
  const { page: pageParam } = await searchParams;
  const data = await getProfile(id);
  if (!data) notFound();

  const { profile, reviews } = data;
  const avgRating = reviews.length ? reviews.reduce((sum, r) => sum + r.rating, 0) / reviews.length : null;
  const isSeller = profile.role === "seller" || profile.role === "both";
  const isBuyer = profile.role === "buyer" || profile.role === "both";

  const currentPage = Math.max(1, Number(pageParam) || 1);
  const sellerSites = isSeller ? await getSellerSites(id, currentPage) : null;

  return (
    <main className="mx-auto max-w-2xl px-6 py-12">
      <div className="mb-6 flex items-start gap-4">
        <ProfileAvatar url={null} name="Verified Seller" size={72} />
        <div className="min-w-0">
          <h1 className="flex flex-wrap items-center gap-2 font-display text-2xl font-medium">
            Verified Seller
            {isSeller && <SellerTierBadge tier={profile.seller_tier} />}
          </h1>
          <div className="mt-1 flex flex-wrap items-center gap-2 text-sm text-muted">
            {profile.country && <span>{profile.country}</span>}
            <span className="rounded-full bg-paper px-2 py-0.5 text-xs font-medium">
              {isSeller && isBuyer ? "Buyer & Seller" : isSeller ? "Seller" : "Buyer"}
            </span>
            {avgRating != null && (
              <span className="text-amber">★ {avgRating.toFixed(1)} ({reviews.length})</span>
            )}
          </div>
        </div>
      </div>

      {isSeller && (
        <TrustBadges
          completionRate={profile.completion_rate}
          avgResponseHours={profile.avg_response_hours}
          disputeRate={profile.dispute_rate}
          completedOrderCount={profile.completed_order_count ?? 0}
          className="mb-6"
        />
      )}

      {profile.bio && (
        <div className="mb-8 rounded-chip border border-line bg-white p-4">
          <p className="mb-2 text-sm font-medium">About</p>
          <FormattedText text={profile.bio} className="text-sm text-muted" />
        </div>
      )}

      {isSeller && (profile.completed_order_count ?? 0) > 0 && (
        <div className="mb-8 flex flex-wrap gap-2">
          <MetricChip label="Completed orders" value={profile.completed_order_count} tone="verified" />
        </div>
      )}

      {isSeller && sellerSites && sellerSites.sites.length > 0 && (
        <div className="mb-8">
          <h2 className="mb-3 font-display text-lg font-medium">Sites listed by this seller</h2>
          <div className="grid gap-4">
            {sellerSites.sites.map((site) => {
              const unlocked = sellerSites.visibleDomains.has(site.id);
              return (
                <SiteCard
                  key={site.id}
                  site={site}
                  href={`/browse/${site.id}`}
                  sellerTier={profile.seller_tier}
                  displayDomain={sellerSites.visibleDomains.get(site.id) ?? site.domain}
                  ctaLabel={unlocked ? "View details" : "View Site"}
                />
              );
            })}
          </div>
          <Pagination basePath={`/profile/${id}`} currentPage={currentPage} totalPages={sellerSites.totalPages} />
        </div>
      )}

      <div>
        <h2 className="mb-3 font-display text-lg font-medium">Reviews</h2>
        <ReviewsList reviews={reviews} />
      </div>
    </main>
  );
}
