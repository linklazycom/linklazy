"use client";

import { useEffect, useState, use as usePromise } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Button } from "@/components/ui/button";
import { MetricChip } from "@/components/ui/metric-chip";
import { RequestLinkForm } from "@/components/orders/request-link-form";
import { SellerTierBadge } from "@/components/reviews/seller-tier-badge";
import { TrustBadges } from "@/components/reviews/trust-badges";
import { ReviewsList } from "@/components/reviews/reviews-list";
import { WatchlistButton } from "@/components/watchlist/watchlist-button";
import { MessageSellerButton } from "@/components/inquiries/message-seller-button";
import { FormattedText } from "@/components/ui/formatted-text";
import { formatTrafficPerMonth } from "@/lib/browse-display";
import type {
  SiteDetail,
  SiteDetailReview,
  SiteDetailSeller,
  SiteDetailSite,
} from "@/lib/db/queries/site-detail";

// Batch A part 2: listing, Verified Seller stats, reviews, own wallet and
// unlock state come from GET /api/browse/[id] on AdminBolt PostgreSQL —
// the same payload as the public detail page. Masking is decided on the
// server (active unlock / owner / admin), so a locked payload never
// contains the URL or guidelines. The type import above is type-only, so
// no PG code reaches the client bundle. Watchlist, seller messaging
// and orders keep their own routes.

export default function SiteDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = usePromise(params);
  const searchParams = useSearchParams();
  const reorderTarget = searchParams.get("reorder_target") ?? undefined;
  const reorderAnchor = searchParams.get("reorder_anchor") ?? undefined;
  const [site, setSite] = useState<SiteDetailSite | null>(null);
  const [seller, setSeller] = useState<SiteDetailSeller | null>(null);
  const [reviews, setReviews] = useState<SiteDetailReview[]>([]);
  // Active unlock, owner, or admin — the server's masking decision.
  const [canSeeIdentity, setCanSeeIdentity] = useState(false);
  const [currentUserId, setCurrentUserId] = useState<string | null>(null);
  const [walletBalance, setWalletBalance] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [unlocking, setUnlocking] = useState(false);

  async function checkUnlockAndLoad() {
    try {
      const res = await fetch(`/api/browse/${encodeURIComponent(id)}`, { cache: "no-store" });
      const body = (await res.json().catch(() => null)) as SiteDetail | { error?: string } | null;
      if (!res.ok || !body || !("site" in body)) {
        setLoadError(
          res.status === 404
            ? "This listing is not available."
            : "Could not load this listing. Please try again."
        );
        return;
      }
      setSite(body.site);
      setSeller(body.seller);
      setReviews(body.reviews);
      setCanSeeIdentity(body.canSeeIdentity);
      setCurrentUserId(body.viewer?.id ?? null);
      setWalletBalance(body.viewer?.walletBalance ?? 0);
      setLoadError(null);
    } catch {
      setLoadError("Could not reach the server. Please check your connection and try again.");
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    checkUnlockAndLoad();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  async function handleUnlock(method: "wallet") {
    setError(null);
    setUnlocking(true);
    try {
      const res = await fetch(`/api/browse/${id}/unlock`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ method }),
      });
      // The API can fail before it ever returns JSON (e.g. an unhandled
      // 500 renders an HTML error page) — parse defensively so that case
      // shows a real error instead of silently doing nothing.
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(
          typeof body.error === "string" ? body.error : "Could not unlock this site. Please try again."
        );
        setUnlocking(false);
        return;
      }
      await checkUnlockAndLoad();
    } catch {
      setError("Could not reach the server. Please check your connection and try again.");
    } finally {
      setUnlocking(false);
    }
  }

  if (loading) return <p className="text-muted">Loading…</p>;
  if (!site) return <p className="text-muted">{loadError ?? "This listing is not available."}</p>;

  const canPayPerView = site.pay_per_view_enabled && site.view_price != null;

  return (
    <div className="max-w-2xl">
      <h1 className="mb-1 flex items-center gap-2 font-display text-2xl font-medium">
        {canSeeIdentity ? site.domain : "Site details"}
        <SellerTierBadge tier={seller?.seller_tier ?? null} />
      </h1>
      {seller && (
        <TrustBadges
          completionRate={seller.completion_rate}
          avgResponseHours={seller.avg_response_hours}
          disputeRate={seller.dispute_rate}
          completedOrderCount={seller.completed_order_count ?? 0}
          className="mb-3"
        />
      )}
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <WatchlistButton siteId={site.id} />
        {currentUserId && site.owner_id !== currentUserId && (
          <MessageSellerButton siteId={site.id} />
        )}
      </div>

      <div className="mb-6 flex flex-wrap gap-2">
        <MetricChip label="Niche" value={site.niche} />
        {site.da != null && <MetricChip label="DA" value={site.da} />}
        {site.pa != null && <MetricChip label="PA" value={site.pa} />}
        {site.dr != null && <MetricChip label="DR" value={site.dr} />}
        {site.organic_traffic != null && (
          <MetricChip label="Traffic" value={formatTrafficPerMonth(site.organic_traffic)} />
        )}
        {site.price_amount != null && (
          <MetricChip label="Price" value={site.price_amount} tone="price" />
        )}
        <MetricChip label="Link type" value={site.link_type} />
        <MetricChip
          label="Order type"
          value={
            site.accepts_paid && site.accepts_exchange
              ? "Order or Exchange"
              : site.accepts_paid
                ? "Order (paid)"
                : "Exchange only"
          }
          tone="verified"
        />
      </div>

      {!canSeeIdentity && (
        <div className="mb-6 rounded-chip border border-line bg-white p-4 text-center">
          <p className="mb-3 text-sm text-muted">
            {canPayPerView
              ? "Unlock this listing to see the site URL, referring domains, backlink count, and seller guidelines. Optional — you can place an order below without unlocking."
              : "This seller hasn't enabled instant unlock for this listing — you can still place an order or exchange request below using the metrics shown above."}
          </p>
          <div className="flex flex-wrap items-center justify-center gap-2">
            {canPayPerView && (
              <Button
                size="sm"
                variant="secondary"
                onClick={() => handleUnlock("wallet")}
                disabled={unlocking || walletBalance < (site.view_price ?? 0)}
              >
                {unlocking ? "Unlocking…" : `Pay ৳${site.view_price} from wallet`}
              </Button>
            )}
          </div>
          {canPayPerView && walletBalance < (site.view_price ?? 0) && (
            <p className="mt-2 text-xs text-muted">
              Wallet balance ৳{walletBalance} isn&apos;t enough to cover this —{" "}
              <Link href="/dashboard/billing" className="underline">
                top up
              </Link>
              .
            </p>
          )}
          {error && (
            <div className="mt-3 rounded-chip border border-red-200 bg-red-50 p-3 text-left text-sm text-red-700">
              <p>{error}</p>
            </div>
          )}
        </div>
      )}

      {canSeeIdentity && (
        <>
          {site.url && (
            <a href={site.url} target="_blank" rel="noreferrer" className="mb-4 block text-sm text-muted underline">
              {site.url}
            </a>
          )}
          <div className="mb-6 flex flex-wrap gap-2">
            {site.referring_domains != null && (
              <MetricChip label="Ref. domains" value={site.referring_domains} />
            )}
            {site.total_backlinks != null && (
              <MetricChip label="Backlinks" value={site.total_backlinks} />
            )}
            {site.indexed_pages != null && <MetricChip label="Indexed" value={site.indexed_pages} />}
            {site.post_count != null && <MetricChip label="Posts" value={site.post_count} />}
            {site.spam_score != null && <MetricChip label="Spam score" value={site.spam_score} />}
            {site.placement != null && <MetricChip label="Placement" value={site.placement} />}
            {site.turnaround_hours != null && (
              <MetricChip label="Turnaround" value={`${site.turnaround_hours}h`} />
            )}
          </div>
          {site.guidelines && (
            <div className="mb-6 rounded-chip border border-line bg-white p-4">
              <p className="mb-2 text-sm font-medium">Seller guidelines</p>
              <FormattedText text={site.guidelines} className="text-sm text-muted" />
            </div>
          )}
        </>
      )}

      {/* Ordering never requires unlocking first — the buyer already has
          enough (DA/DR/traffic/price) from the metrics chips above to
          decide, and paying for the link is itself the "purchase";
          gating it behind a separate view-quota spend was redundant
          friction (and confusingly looked like a broken button). */}
      {(site.accepts_paid || site.accepts_exchange) && site.owner_id !== currentUserId && (
        <RequestLinkForm
          siteId={site.id}
          acceptsExchange={site.accepts_exchange}
          acceptsPaid={site.accepts_paid}
          priceAmount={site.price_amount}
          defaultTargetUrl={reorderTarget}
          defaultAnchorText={reorderAnchor}
        />
      )}

      <div className="mt-8">
        <h2 className="mb-3 font-display text-lg font-medium">Seller reviews</h2>
        <ReviewsList reviews={reviews} />
      </div>
    </div>
  );
}
