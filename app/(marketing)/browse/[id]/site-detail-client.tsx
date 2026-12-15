"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { MetricChip } from "@/components/ui/metric-chip";
import { DrBadge } from "@/components/sites/dr-badge";
import { SellerTierBadge } from "@/components/reviews/seller-tier-badge";
import { TrustBadges } from "@/components/reviews/trust-badges";
import { ReviewsList } from "@/components/reviews/reviews-list";
import { AdSlotClient } from "@/components/ads/ad-slot-client";
import { SellerSidebarCard } from "@/components/profile/seller-sidebar-card";
import { RequestLinkForm } from "@/components/orders/request-link-form";
import { Money } from "@/components/currency/money";
import { formatTrafficPerMonth } from "@/lib/browse-display";
import { FormattedText } from "@/components/ui/formatted-text";
import type {
  SiteDetail,
  SiteDetailReview,
  SiteDetailSeller,
  SiteDetailSite,
} from "@/lib/db/queries/site-detail";

// Batch A part 2: every read on this page (listing, Verified Seller card,
// reviews, own wallet, unlock state) comes from GET /api/browse/[id] on
// AdminBolt PostgreSQL. The browser no longer talks to Supabase here, and
// masking is decided on the server: a locked payload contains only the
// masked domain, never the URL or guidelines. The type import above is
// type-only, so no PG code reaches the client bundle.

export function SiteDetailClient({
  id,
  signupOpen = false,
}: {
  id: string;
  /** Server-decided, fail closed: only site_settings.signup_open === "on". */
  signupOpen?: boolean;
}) {
  const [site, setSite] = useState<SiteDetailSite | null>(null);
  const [seller, setSeller] = useState<SiteDetailSeller | null>(null);
  const [reviews, setReviews] = useState<SiteDetailReview[]>([]);
  // Active unlock, owner, or admin — the server's masking decision.
  const [canSeeIdentity, setCanSeeIdentity] = useState(false);
  const [isLoggedIn, setIsLoggedIn] = useState(false);
  const [currentUserId, setCurrentUserId] = useState<string | null>(null);
  const [walletBalance, setWalletBalance] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);

  async function load() {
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
      setIsLoggedIn(Boolean(body.viewer));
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
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  async function handleUnlock(method: "wallet" = "wallet") {
    setError(null);
    setBusy(true);
    try {
      const res = await fetch(`/api/browse/${id}/unlock`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ method }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(typeof body.error === "string" ? body.error : "Could not unlock this site.");
        return;
      }
      await load();
    } catch {
      setError("Could not reach the server. Please check your connection and try again.");
    } finally {
      setBusy(false);
    }
  }

  if (loading) return <main className="mx-auto max-w-2xl px-6 py-16 text-muted">Loading…</main>;
  if (!site) {
    return (
      <main className="mx-auto max-w-2xl px-6 py-16 text-muted">
        {loadError ?? "This listing is not available."}
      </main>
    );
  }

  const canPayPerView = site.pay_per_view_enabled && site.view_price != null;
  const isOwner = Boolean(currentUserId && currentUserId === site.owner_id);

  return (
    <main className="mx-auto max-w-5xl px-6 py-12">
      <div className="grid gap-8 lg:grid-cols-[1fr_320px]">
        <div className="min-w-0">
          <h1 className="mb-1 flex items-center gap-2 font-display text-2xl font-medium">
            {site.domain}
            <SellerTierBadge tier={seller?.seller_tier ?? null} />
          </h1>
          {seller && (
            <TrustBadges
              completionRate={seller.completion_rate}
              avgResponseHours={seller.avg_response_hours}
              disputeRate={seller.dispute_rate}
              completedOrderCount={seller.completed_order_count ?? 0}
              className="mb-3 lg:hidden"
            />
          )}

      <div className="mb-6 flex flex-wrap gap-2">
        <MetricChip label="Niche" value={site.niche} />
        {site.da != null && <MetricChip label="DA" value={site.da} />}
        {site.pa != null && <MetricChip label="PA" value={site.pa} />}
        <DrBadge selfReportedDr={site.dr} verifiedDr={site.dr_verified} />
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
        <div className="mb-6 rounded-chip border border-line bg-white p-6 text-center">
          <p className="mb-4 text-sm text-muted">
            {!isLoggedIn
              ? "Log in to see the site URL, referring domains, backlink count, and seller guidelines. Not required to place an order below — DA/DR/traffic and price are already shown above."
              : canPayPerView
                ? "Unlock this listing to see the site URL, referring domains, backlink count, and seller guidelines. Optional — you can place an order below without unlocking."
                : "This seller hasn't enabled instant unlock for this listing — you can still place an order or exchange request below using the metrics shown above."}
          </p>
          {!isLoggedIn ? (
            // Always log in first, returning to this listing afterwards
            // (?next= is honoured by the login form). The signup link only
            // exists while signup is actually open -- while it is closed
            // this used to send every logged-out visitor to a dead
            // /register page.
            <div className="flex flex-wrap items-center justify-center gap-2">
              <Link href={`/login?next=${encodeURIComponent(`/browse/${id}`)}`}>
                <Button>Log in</Button>
              </Link>
              {signupOpen && (
                <Link href={`/register?next=${encodeURIComponent(`/browse/${id}`)}`}>
                  <Button variant="secondary">Sign up</Button>
                </Link>
              )}
            </div>
          ) : (
            <div className="flex flex-wrap items-center justify-center gap-2">
              {canPayPerView && (
                <Button
                  variant="primary"
                  onClick={() => handleUnlock("wallet")}
                  disabled={busy || walletBalance < (site.view_price ?? 0)}
                >
                  {busy
                    ? "Unlocking…"
                    : (
                      <>
                        Pay <Money amount={site.view_price ?? 0} /> from wallet
                      </>
                    )}
                </Button>
              )}
            </div>
          )}
          {isLoggedIn && canPayPerView && walletBalance < (site.view_price ?? 0) && (
            <p className="mt-2 text-xs text-muted">
              Wallet balance <Money amount={walletBalance} /> — not enough to pay{" "}
              <Money amount={site.view_price ?? 0} />.{" "}
              <Link href="/dashboard/billing" className="underline">
                Top up
              </Link>
            </p>
          )}
          {error && <p className="mt-3 text-sm text-red-600">{error}</p>}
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

      {/* Ordering never requires unlocking first — the metrics chips above
          (DA/DR/traffic/price) are already enough to decide, and paying for
          the link is itself the "purchase". Gating it behind a separate
          view-unlock was redundant friction. */}
      {isLoggedIn && !isOwner && (site.accepts_paid || site.accepts_exchange) && (
        <RequestLinkForm
          siteId={site.id}
          acceptsExchange={site.accepts_exchange}
          acceptsPaid={site.accepts_paid}
          priceAmount={site.price_amount}
        />
      )}

      <div className="mt-8">
        <h2 className="mb-3 font-display text-lg font-medium">Seller reviews</h2>
        <ReviewsList reviews={reviews} />
        <AdSlotClient placement="site_detail_bottom" />
      </div>
        </div>

        {seller && site.owner_id && (
          <aside className="lg:sticky lg:top-6 lg:self-start">
            <SellerSidebarCard
              seller={{ id: site.owner_id, ...seller }}
              avgRating={reviews.length ? reviews.reduce((sum, r) => sum + r.rating, 0) / reviews.length : null}
              reviewCount={reviews.length}
            />
          </aside>
        )}
      </div>
    </main>
  );
}
