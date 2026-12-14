import { and, desc, eq, gt, isNull, ne, or } from "drizzle-orm";
import { getDb } from "../client";
import { creditsLedger, profiles, reviews, sites, siteUnlocks } from "../schema";
import { maskDomain } from "./public";

/**
 * Listing-detail reads on AdminBolt PostgreSQL (Batch A part 2).
 *
 * This replaces the Supabase `sites_public` / `public_profile_cards`
 * views for the detail pages with plain Drizzle queries — no PG view is
 * created. There is no RLS in front of these queries, so every rule the
 * views enforced is explicit here:
 *
 *   - Row visibility: an approved listing, or the owner's / a non-banned
 *     admin's own view of a non-approved one. Anything else is null, so
 *     callers answer 404 without revealing that the row exists.
 *   - Identity (real domain, URL, guidelines and the gated metrics the
 *     locked pages never fetched): only a viewer with an active PPV
 *     wallet unlock (unexpired, not reversed) or a legacy quota unlock
 *     (credits_ledger 'unlock_spend'), the owner, or a non-banned admin.
 *     Everyone else gets the masked domain and nulls. Note this is
 *     deliberately stricter than the old view, which also let order
 *     parties see the identity on the listing page; order pages are a
 *     later batch and must do their own explicit party check.
 *   - Seller: the real name / avatar columns are never even selected.
 *     The card is always "Verified Seller" with no avatar, matching the
 *     browse / sidebar / profile display.
 *   - Wallet: only the viewer's own balance, scoped by viewer id.
 *
 * The site object is built field by field from an explicit allowlist —
 * never spread from the row — so admin_notes / rejection_reason / future
 * columns cannot leak by accident. Field names stay snake_case to match
 * the rows the detail clients already consumed.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: string): boolean {
  return UUID_RE.test(value);
}

/** The slice of getGuardUser() this module needs. */
export interface SiteDetailViewer {
  id: string;
  role: string;
  isBanned: boolean;
}

export interface SiteDetailSite {
  id: string;
  owner_id: string;
  /** Real domain only when canSeeIdentity; otherwise the masked form. */
  domain: string;
  /** Gated: null unless canSeeIdentity. */
  url: string | null;
  niche: string;
  /** Gated: null unless canSeeIdentity (locked pages never fetched it). */
  language: string | null;
  da: number | null;
  pa: number | null;
  dr: number | null;
  dr_verified: number | null;
  organic_traffic: number | null;
  referring_domains: number | null;
  total_backlinks: number | null;
  indexed_pages: number | null;
  post_count: number | null;
  spam_score: number | null;
  price_amount: number | null;
  accepts_exchange: boolean;
  accepts_paid: boolean;
  link_type: string;
  placement: string | null;
  turnaround_hours: number | null;
  guidelines: string | null;
  pay_per_view_enabled: boolean;
  view_price: number | null;
}

export interface SiteDetailSeller {
  seller_tier: string | null;
  response_rate: number | null;
  completion_rate: number | null;
  avg_response_hours: number | null;
  dispute_rate: number | null;
  completed_order_count: number;
  /** Always "Verified Seller" — the real seller name is never selected. */
  display_name: string;
  avatar_url: null;
  bio: string | null;
  country: string | null;
}

export interface SiteDetailReview {
  id: string;
  rating: number;
  comment: string | null;
  created_at: string;
}

export interface SiteDetail {
  site: SiteDetailSite;
  seller: SiteDetailSeller | null;
  reviews: SiteDetailReview[];
  /** Active wallet unlock or legacy quota unlock for this viewer. */
  unlocked: boolean;
  /** unlocked, owner, or non-banned admin: identity fields are present. */
  canSeeIdentity: boolean;
  /** Null when signed out; otherwise the viewer's own id + wallet balance. */
  viewer: { id: string; walletBalance: number } | null;
}

export interface PublicSiteFields {
  id: string;
  niche: string;
  da: number | null;
  dr: number | null;
  dr_verified: number | null;
  organic_traffic: number | null;
  price_amount: number | null;
  link_type: string;
  accepts_exchange: boolean;
  accepts_paid: boolean;
}

/** Drizzle returns numeric columns as strings; the clients expect numbers. */
function num(value: string | number | null): number | null {
  if (value === null) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/**
 * Fields safe to expose pre-unlock, for the public detail page's metadata
 * and structured data. Approved listings only, and domain/url are not
 * selected at all: metadata is public (page source, search results, link
 * previews) even to someone who never opens the page.
 */
export async function dbPublicSiteFields(id: string): Promise<PublicSiteFields | null> {
  if (!isUuid(id)) return null;
  const rows = await getDb()
    .select({
      id: sites.id,
      niche: sites.niche,
      da: sites.da,
      dr: sites.dr,
      dr_verified: sites.drVerified,
      organic_traffic: sites.organicTraffic,
      price_amount: sites.priceAmount,
      link_type: sites.linkType,
      accepts_exchange: sites.acceptsExchange,
      accepts_paid: sites.acceptsPaid,
    })
    .from(sites)
    .where(and(eq(sites.id, id), eq(sites.status, "approved")))
    .limit(1);
  return rows[0] ?? null;
}

/**
 * Full detail payload for one listing and one viewer (null = signed out).
 * Returns null for a missing id, a malformed id, or a non-approved
 * listing the viewer may not see.
 */
export async function dbSiteDetail(
  id: string,
  viewer: SiteDetailViewer | null
): Promise<SiteDetail | null> {
  if (!isUuid(id)) return null;
  // Guard ids are UUIDs in both auth modes; anything else can only be a
  // broken session, and must not reach a uuid column as a query error.
  const viewerUser = viewer && isUuid(viewer.id) ? viewer : null;
  const db = getDb();

  const siteRows = await db
    .select({
      id: sites.id,
      ownerId: sites.ownerId,
      url: sites.url,
      domain: sites.domain,
      niche: sites.niche,
      language: sites.language,
      status: sites.status,
      da: sites.da,
      pa: sites.pa,
      dr: sites.dr,
      drVerified: sites.drVerified,
      organicTraffic: sites.organicTraffic,
      referringDomains: sites.referringDomains,
      totalBacklinks: sites.totalBacklinks,
      indexedPages: sites.indexedPages,
      postCount: sites.postCount,
      spamScore: sites.spamScore,
      priceAmount: sites.priceAmount,
      acceptsExchange: sites.acceptsExchange,
      acceptsPaid: sites.acceptsPaid,
      linkType: sites.linkType,
      placement: sites.placement,
      turnaroundHours: sites.turnaroundHours,
      guidelines: sites.guidelines,
      payPerViewEnabled: sites.payPerViewEnabled,
      viewPrice: sites.viewPrice,
    })
    .from(sites)
    .where(eq(sites.id, id))
    .limit(1);
  const site = siteRows[0];
  if (!site) return null;

  const isOwner = viewerUser !== null && viewerUser.id === site.ownerId;
  // A banned admin gets no admin sight (matching lib/require-admin.ts).
  const isAdmin = viewerUser !== null && viewerUser.role === "admin" && !viewerUser.isBanned;
  if (site.status !== "approved" && !isOwner && !isAdmin) return null;

  const [sellerRows, reviewRows, walletRows, walletUnlockRows, quotaUnlockRows] = await Promise.all([
    db
      .select({
        sellerTier: profiles.sellerTier,
        responseRate: profiles.responseRate,
        completionRate: profiles.completionRate,
        avgResponseHours: profiles.avgResponseHours,
        disputeRate: profiles.disputeRate,
        completedOrderCount: profiles.completedOrderCount,
        bio: profiles.bio,
        country: profiles.country,
      })
      .from(profiles)
      .where(eq(profiles.id, site.ownerId))
      .limit(1),
    db
      .select({
        id: reviews.id,
        rating: reviews.rating,
        comment: reviews.comment,
        createdAt: reviews.createdAt,
      })
      .from(reviews)
      .where(eq(reviews.revieweeId, site.ownerId))
      .orderBy(desc(reviews.createdAt))
      .limit(20),
    viewerUser
      ? db
          .select({ walletBalance: profiles.walletBalance })
          .from(profiles)
          .where(eq(profiles.id, viewerUser.id))
          .limit(1)
      : Promise.resolve([]),
    viewerUser
      ? db
          .select({ id: siteUnlocks.id })
          .from(siteUnlocks)
          .where(
            and(
              eq(siteUnlocks.buyerId, viewerUser.id),
              eq(siteUnlocks.siteId, site.id),
              or(isNull(siteUnlocks.expiresAt), gt(siteUnlocks.expiresAt, new Date())),
              ne(siteUnlocks.earningStatus, "reversed")
            )
          )
          .limit(1)
      : Promise.resolve([]),
    viewerUser
      ? db
          .select({ id: creditsLedger.id })
          .from(creditsLedger)
          .where(
            and(
              eq(creditsLedger.userId, viewerUser.id),
              eq(creditsLedger.type, "unlock_spend"),
              eq(creditsLedger.relatedSiteId, site.id)
            )
          )
          .limit(1)
      : Promise.resolve([]),
  ]);

  const unlocked = walletUnlockRows.length > 0 || quotaUnlockRows.length > 0;
  const canSeeIdentity = unlocked || isOwner || isAdmin;
  const seller = sellerRows[0];

  return {
    site: {
      id: site.id,
      owner_id: site.ownerId,
      domain: canSeeIdentity ? (site.domain ?? "****") : (maskDomain(site.domain) ?? "****"),
      url: canSeeIdentity ? site.url : null,
      niche: site.niche,
      language: canSeeIdentity ? site.language : null,
      da: site.da,
      pa: site.pa,
      dr: site.dr,
      dr_verified: site.drVerified,
      organic_traffic: site.organicTraffic,
      referring_domains: canSeeIdentity ? site.referringDomains : null,
      total_backlinks: canSeeIdentity ? site.totalBacklinks : null,
      indexed_pages: canSeeIdentity ? site.indexedPages : null,
      post_count: canSeeIdentity ? site.postCount : null,
      spam_score: canSeeIdentity ? num(site.spamScore) : null,
      price_amount: site.priceAmount,
      accepts_exchange: site.acceptsExchange,
      accepts_paid: site.acceptsPaid,
      link_type: site.linkType,
      placement: canSeeIdentity ? site.placement : null,
      turnaround_hours: canSeeIdentity ? site.turnaroundHours : null,
      guidelines: canSeeIdentity ? site.guidelines : null,
      pay_per_view_enabled: site.payPerViewEnabled,
      view_price: site.viewPrice,
    },
    seller: seller
      ? {
          seller_tier: seller.sellerTier,
          response_rate: num(seller.responseRate),
          completion_rate: num(seller.completionRate),
          avg_response_hours: num(seller.avgResponseHours),
          dispute_rate: num(seller.disputeRate),
          completed_order_count: seller.completedOrderCount ?? 0,
          display_name: "Verified Seller",
          avatar_url: null,
          bio: seller.bio,
          country: seller.country,
        }
      : null,
    reviews: reviewRows.map((r) => ({
      id: r.id,
      rating: r.rating,
      comment: r.comment,
      created_at: r.createdAt.toISOString(),
    })),
    unlocked,
    canSeeIdentity,
    viewer: viewerUser ? { id: viewerUser.id, walletBalance: walletRows[0]?.walletBalance ?? 0 } : null,
  };
}
