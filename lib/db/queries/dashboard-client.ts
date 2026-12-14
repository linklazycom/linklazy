import { and, asc, desc, eq, gt, inArray, isNull, ne, or } from "drizzle-orm";
import { getDb } from "../client";
import {
  creditsLedger,
  exchangeMatches,
  orders,
  profiles,
  reviews,
  savedSearches,
  siteLinkSlots,
  sites,
  siteUnlocks,
  siteVerifications,
} from "../schema";
import { maskDomain } from "./public";
import { isUuid } from "./site-detail";
import { computeMatchScore } from "@/lib/match-score";
import { domainForViewer, termsForViewer, type MatchTerms } from "@/lib/match-flow";

/**
 * Dashboard client-page reads on AdminBolt PostgreSQL (Batch B part 2).
 *
 * These are the reads behind the bulk-order, order-detail, saved-searches,
 * site matches/slots/verify and match-detail client pages, served by the
 * purpose-built routes under app/api/dashboard/reads/. There is no RLS in
 * front of these queries and no generic table proxy, so every rule is
 * explicit here:
 *
 *   - The viewer must be a signed-in, non-banned, non-suspended user (the
 *     dashboard layout already redirects banned/suspended users; the API
 *     must not be a way around it). That also means every "admin" below
 *     is a non-banned, non-suspended admin.
 *   - Orders: only the buyer, the seller, or an admin. Site slots and
 *     exchange candidates: only the site owner or an admin. Site
 *     verification: the owner only, because the payload carries the
 *     ownership-verification token the owner has to publish. Saved
 *     searches: the viewer's own rows only. A match proposal: only an
 *     owner of one of its two sites, exactly as the old route had it.
 *   - Anything missing, malformed, or not the viewer's returns null, so
 *     callers answer 404 without revealing that the row exists.
 *   - Listing identity follows lib/db/queries/site-detail.ts: the real
 *     domain only for the owner, an admin, or an active unlock (unexpired
 *     and not reversed wallet unlock, or a legacy credits_ledger
 *     'unlock_spend'); everyone else gets the masked domain. Bulk order
 *     shows approved listings only. In a match proposal the other owner's
 *     domain and page address stay masked until the exchange is accepted
 *     (lib/match-flow.ts), even for someone who unlocked the listing
 *     elsewhere — that is the rule the old route enforced.
 *   - Seller identity: the real name / avatar columns are never even
 *     selected. A seller counterparty is always "Verified Seller" with
 *     no avatar; a buyer counterparty is "LinkLazy member", also with no
 *     avatar.
 *
 * Every payload is built field by field from an explicit allowlist —
 * never selected with `*` and never spread from the row — so admin_notes,
 * commission fields, ban/flag state or future columns cannot leak by
 * accident. Field names stay snake_case to match the rows the clients
 * already consumed. Writes keep their existing routes (Batch C).
 */

/** The slice of getGuardUser() this module needs. */
export interface DashboardViewer {
  id: string;
  role: string;
  isBanned: boolean;
  isSuspended: boolean;
}

/**
 * A viewer who may use the dashboard at all, or null. Guard ids are UUIDs
 * in PG mode; anything else can only be a broken session, and must not
 * reach a uuid column as a query error.
 */
function eligible(viewer: DashboardViewer): DashboardViewer | null {
  if (!isUuid(viewer.id) || viewer.isBanned || viewer.isSuspended) return null;
  return viewer;
}

/** Eligible viewers are already non-banned and non-suspended. */
function isAdmin(viewer: DashboardViewer): boolean {
  return viewer.role === "admin";
}

/** Drizzle returns numeric columns as strings; the clients expect numbers. */
function num(value: string | number | null): number | null {
  if (value === null) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/**
 * Which of these listings the viewer has actively unlocked, using exactly
 * the site-detail rule: an unexpired, not-reversed wallet unlock or a
 * legacy quota unlock (credits_ledger 'unlock_spend').
 */
async function unlockedSiteIds(viewerId: string, siteIds: string[]): Promise<Set<string>> {
  if (!siteIds.length) return new Set();
  const db = getDb();
  const [walletRows, quotaRows] = await Promise.all([
    db
      .select({ siteId: siteUnlocks.siteId })
      .from(siteUnlocks)
      .where(
        and(
          eq(siteUnlocks.buyerId, viewerId),
          inArray(siteUnlocks.siteId, siteIds),
          or(isNull(siteUnlocks.expiresAt), gt(siteUnlocks.expiresAt, new Date())),
          ne(siteUnlocks.earningStatus, "reversed")
        )
      ),
    db
      .select({ siteId: creditsLedger.relatedSiteId })
      .from(creditsLedger)
      .where(
        and(
          eq(creditsLedger.userId, viewerId),
          eq(creditsLedger.type, "unlock_spend"),
          inArray(creditsLedger.relatedSiteId, siteIds)
        )
      ),
  ]);
  const unlocked = new Set<string>();
  for (const row of [...walletRows, ...quotaRows]) {
    if (row.siteId) unlocked.add(row.siteId);
  }
  return unlocked;
}

/** The domain as this viewer may see it (site-detail identity rule). */
function domainOrMasked(
  site: { id: string; ownerId: string; domain: string | null },
  viewer: DashboardViewer,
  unlocked: Set<string>
): string {
  const canSeeIdentity = site.ownerId === viewer.id || isAdmin(viewer) || unlocked.has(site.id);
  return canSeeIdentity ? (site.domain ?? "****") : (maskDomain(site.domain) ?? "****");
}

// ---------------------------------------------------------------------------
// Bulk-order review
// ---------------------------------------------------------------------------

export interface BulkOrderSite {
  id: string;
  /** Real domain only for owner / admin / active unlock; otherwise masked. */
  domain: string;
  niche: string;
  price_amount: number | null;
}

export interface BulkOrderReview {
  sites: BulkOrderSite[];
  /** The viewer's own wallet balance. */
  walletBalance: number;
}

/**
 * How many ids one review read will look up. The bulk write routes accept
 * at most 10 orders; this only bounds a hand-edited URL.
 */
const MAX_BULK_REVIEW_IDS = 50;

/**
 * Approved listings for the bulk-order review page, in the order they were
 * requested, plus the viewer's own wallet balance. Malformed, duplicate,
 * missing and non-approved ids are simply absent, as they were when the
 * page read the old public view.
 */
export async function dbBulkOrderReview(
  requestedIds: string[],
  viewer: DashboardViewer
): Promise<BulkOrderReview | null> {
  const user = eligible(viewer);
  if (!user) return null;
  const ids = [...new Set(requestedIds.filter(isUuid))].slice(0, MAX_BULK_REVIEW_IDS);
  const db = getDb();

  const [siteRows, walletRows] = await Promise.all([
    ids.length
      ? db
          .select({
            id: sites.id,
            ownerId: sites.ownerId,
            domain: sites.domain,
            niche: sites.niche,
            priceAmount: sites.priceAmount,
          })
          .from(sites)
          .where(and(inArray(sites.id, ids), eq(sites.status, "approved")))
      : Promise.resolve([]),
    db
      .select({ walletBalance: profiles.walletBalance })
      .from(profiles)
      .where(eq(profiles.id, user.id))
      .limit(1),
  ]);

  const unlocked = await unlockedSiteIds(user.id, siteRows.map((s) => s.id));
  const byId = new Map(siteRows.map((s) => [s.id, s]));

  return {
    sites: ids.flatMap((id) => {
      const site = byId.get(id);
      return site
        ? [
            {
              id: site.id,
              domain: domainOrMasked(site, user, unlocked),
              niche: site.niche,
              price_amount: site.priceAmount,
            },
          ]
        : [];
    }),
    walletBalance: walletRows[0]?.walletBalance ?? 0,
  };
}

// ---------------------------------------------------------------------------
// Order detail
// ---------------------------------------------------------------------------

export interface OrderDetailOrder {
  id: string;
  buyer_id: string;
  seller_id: string;
  order_type: string;
  status: string;
  target_url: string;
  anchor_text: string;
  notes: string | null;
  price_amount: number | null;
  proof_url: string | null;
  proof_screenshot_url: string | null;
  deadline_at: string | null;
}

export interface OrderCounterpartyReview {
  id: string;
  rating: number;
  comment: string | null;
  created_at: string;
}

export interface OrderCounterpartyProfile {
  id: string;
  /** "Verified Seller" or "LinkLazy member" — the real name is never selected. */
  display_name: string;
  avatar_url: null;
  bio: string | null;
  country: string | null;
  role: string;
  seller_tier: string | null;
  completion_rate: number | null;
  avg_response_hours: number | null;
  dispute_rate: number | null;
  completed_order_count: number;
}

export interface OrderDetail {
  userId: string;
  order: OrderDetailOrder;
  counterpartyId: string;
  counterpartyReviews: OrderCounterpartyReview[];
  counterpartyProfile: OrderCounterpartyProfile | null;
  hasReviewed: boolean;
}

/**
 * One order for its buyer, its seller, or an admin — nobody else, and a
 * missing or malformed id looks exactly the same as someone else's order.
 * Only the fields the page renders are selected (no commission, no link
 * checker state, no site id). The delivery proof is part of the order the
 * parties are entitled to see; the counterparty's real name and avatar
 * are not selected at all.
 */
export async function dbOrderDetail(
  id: string,
  viewer: DashboardViewer
): Promise<OrderDetail | null> {
  const user = eligible(viewer);
  if (!user || !isUuid(id)) return null;
  const db = getDb();

  const orderRows = await db
    .select({
      id: orders.id,
      buyerId: orders.buyerId,
      sellerId: orders.sellerId,
      orderType: orders.orderType,
      status: orders.status,
      targetUrl: orders.targetUrl,
      anchorText: orders.anchorText,
      notes: orders.notes,
      priceAmount: orders.priceAmount,
      proofUrl: orders.proofUrl,
      proofScreenshotUrl: orders.proofScreenshotUrl,
      deadlineAt: orders.deadlineAt,
    })
    .from(orders)
    .where(eq(orders.id, id))
    .limit(1);
  const order = orderRows[0];
  if (!order) return null;
  if (order.buyerId !== user.id && order.sellerId !== user.id && !isAdmin(user)) return null;

  // Same choice the page always made: the seller for the buyer, the buyer
  // for everyone else who may see the order (the seller, or an admin).
  const counterpartyId = order.buyerId === user.id ? order.sellerId : order.buyerId;

  const [reviewRows, profileRows, existingReviewRows] = await Promise.all([
    db
      .select({
        id: reviews.id,
        rating: reviews.rating,
        comment: reviews.comment,
        createdAt: reviews.createdAt,
      })
      .from(reviews)
      .where(eq(reviews.revieweeId, counterpartyId))
      .orderBy(desc(reviews.createdAt))
      .limit(20),
    db
      .select({
        id: profiles.id,
        bio: profiles.bio,
        country: profiles.country,
        role: profiles.role,
        sellerTier: profiles.sellerTier,
        completionRate: profiles.completionRate,
        avgResponseHours: profiles.avgResponseHours,
        disputeRate: profiles.disputeRate,
        completedOrderCount: profiles.completedOrderCount,
      })
      .from(profiles)
      .where(eq(profiles.id, counterpartyId))
      .limit(1),
    db
      .select({ id: reviews.id })
      .from(reviews)
      .where(and(eq(reviews.orderId, order.id), eq(reviews.reviewerId, user.id)))
      .limit(1),
  ]);
  const profile = profileRows[0];

  return {
    userId: user.id,
    order: {
      id: order.id,
      buyer_id: order.buyerId,
      seller_id: order.sellerId,
      order_type: order.orderType,
      status: order.status,
      target_url: order.targetUrl,
      anchor_text: order.anchorText,
      notes: order.notes,
      price_amount: order.priceAmount,
      proof_url: order.proofUrl,
      proof_screenshot_url: order.proofScreenshotUrl,
      deadline_at: order.deadlineAt ? order.deadlineAt.toISOString() : null,
    },
    counterpartyId,
    counterpartyReviews: reviewRows.map((r) => ({
      id: r.id,
      rating: r.rating,
      comment: r.comment,
      created_at: r.createdAt.toISOString(),
    })),
    counterpartyProfile: profile
      ? {
          id: profile.id,
          display_name: counterpartyId === order.sellerId ? "Verified Seller" : "LinkLazy member",
          avatar_url: null,
          bio: profile.bio,
          country: profile.country,
          role: profile.role,
          seller_tier: profile.sellerTier,
          completion_rate: num(profile.completionRate),
          avg_response_hours: num(profile.avgResponseHours),
          dispute_rate: num(profile.disputeRate),
          completed_order_count: profile.completedOrderCount ?? 0,
        }
      : null,
    hasReviewed: existingReviewRows.length > 0,
  };
}

// ---------------------------------------------------------------------------
// Saved searches
// ---------------------------------------------------------------------------

export interface SavedSearchRow {
  id: string;
  name: string | null;
  filters: Record<string, string>;
  email_alerts: boolean;
  created_at: string;
}

/**
 * The filters column is free-form JSON the viewer's own client wrote; the
 * page only ever uses flat string values, so nested values are dropped
 * instead of being handed back as-is.
 */
function flatFilters(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const filters: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === "string") filters[key] = entry;
    else if (typeof entry === "number" || typeof entry === "boolean") filters[key] = String(entry);
  }
  return filters;
}

/** The viewer's own saved searches, newest first. No admin view. */
export async function dbSavedSearches(
  viewer: DashboardViewer
): Promise<{ searches: SavedSearchRow[] } | null> {
  const user = eligible(viewer);
  if (!user) return null;

  const rows = await getDb()
    .select({
      id: savedSearches.id,
      name: savedSearches.name,
      filters: savedSearches.filters,
      emailAlerts: savedSearches.emailAlerts,
      createdAt: savedSearches.createdAt,
    })
    .from(savedSearches)
    .where(eq(savedSearches.userId, user.id))
    .orderBy(desc(savedSearches.createdAt));

  return {
    searches: rows.map((r) => ({
      id: r.id,
      name: r.name,
      filters: flatFilters(r.filters),
      email_alerts: r.emailAlerts,
      created_at: r.createdAt.toISOString(),
    })),
  };
}

// ---------------------------------------------------------------------------
// One site: exchange candidates, link slots, ownership verification
// ---------------------------------------------------------------------------

interface OwnedSite {
  id: string;
  ownerId: string;
  url: string;
  domain: string | null;
  niche: string;
  status: string;
  da: number | null;
}

/**
 * The site behind a dashboard site page, if this viewer may see it there:
 * its owner, or (unless `ownerOnly`) an admin. Any status — owners manage
 * pending listings too. Null for missing, malformed, or someone else's.
 */
async function siteForViewer(
  id: string,
  user: DashboardViewer,
  ownerOnly: boolean
): Promise<OwnedSite | null> {
  if (!isUuid(id)) return null;
  const rows = await getDb()
    .select({
      id: sites.id,
      ownerId: sites.ownerId,
      url: sites.url,
      domain: sites.domain,
      niche: sites.niche,
      status: sites.status,
      da: sites.da,
    })
    .from(sites)
    .where(eq(sites.id, id))
    .limit(1);
  const site = rows[0];
  if (!site) return null;
  if (site.ownerId !== user.id && (ownerOnly || !isAdmin(user))) return null;
  return site;
}

export interface SiteMatchCandidate {
  id: string;
  /** Real domain only for owner / admin / active unlock; otherwise masked. */
  domain: string;
  niche: string;
  da: number | null;
  dr: number | null;
  organic_traffic: number | null;
  score: number;
}

export interface SiteMatches {
  site: { id: string; domain: string; niche: string; da: number | null };
  candidates: SiteMatchCandidate[];
}

/**
 * Exchange partners for the owner's (or an admin's view of a) site:
 * approved, exchange-accepting listings scored exactly as the page scored
 * them, best 15. Scoring happens here so the whole directory no longer
 * has to be sent to the browser to pick 15 rows out of it.
 */
export async function dbSiteMatches(
  id: string,
  viewer: DashboardViewer
): Promise<SiteMatches | null> {
  const user = eligible(viewer);
  if (!user) return null;
  const site = await siteForViewer(id, user, false);
  if (!site) return null;

  const others = await getDb()
    .select({
      id: sites.id,
      ownerId: sites.ownerId,
      domain: sites.domain,
      niche: sites.niche,
      da: sites.da,
      dr: sites.dr,
      organicTraffic: sites.organicTraffic,
    })
    .from(sites)
    .where(
      and(eq(sites.status, "approved"), eq(sites.acceptsExchange, true), ne(sites.id, site.id))
    )
    // The old read had no order, so equal scores came back in whatever
    // order the database chose; a fixed one keeps the list stable.
    .orderBy(asc(sites.id));

  const best = others
    .map((other) => ({ other, score: computeMatchScore(site, other) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, 15);
  const unlocked = await unlockedSiteIds(user.id, best.map(({ other }) => other.id));

  return {
    site: { id: site.id, domain: site.domain ?? "****", niche: site.niche, da: site.da },
    candidates: best.map(({ other, score }) => ({
      id: other.id,
      domain: domainOrMasked(other, user, unlocked),
      niche: other.niche,
      da: other.da,
      dr: other.dr,
      organic_traffic: other.organicTraffic,
      score,
    })),
  };
}

export interface SiteSlotRow {
  id: string;
  label: string | null;
  link_type: string;
  placement: string;
  price_amount: number | null;
  accepts_exchange: boolean;
  accepts_paid: boolean;
  is_active: boolean;
}

/** A site's link slots for its owner or an admin, oldest first. */
export async function dbSiteSlots(
  id: string,
  viewer: DashboardViewer
): Promise<{ domain: string; slots: SiteSlotRow[] } | null> {
  const user = eligible(viewer);
  if (!user) return null;
  const site = await siteForViewer(id, user, false);
  if (!site) return null;

  const rows = await getDb()
    .select({
      id: siteLinkSlots.id,
      label: siteLinkSlots.label,
      linkType: siteLinkSlots.linkType,
      placement: siteLinkSlots.placement,
      priceAmount: siteLinkSlots.priceAmount,
      acceptsExchange: siteLinkSlots.acceptsExchange,
      acceptsPaid: siteLinkSlots.acceptsPaid,
      isActive: siteLinkSlots.isActive,
    })
    .from(siteLinkSlots)
    .where(eq(siteLinkSlots.siteId, site.id))
    .orderBy(asc(siteLinkSlots.createdAt));

  return {
    domain: site.domain ?? "",
    slots: rows.map((r) => ({
      id: r.id,
      label: r.label,
      link_type: r.linkType,
      placement: r.placement,
      price_amount: r.priceAmount,
      accepts_exchange: r.acceptsExchange,
      accepts_paid: r.acceptsPaid,
      is_active: r.isActive,
    })),
  };
}

export interface SiteVerification {
  site: { url: string; status: string };
  verification: { id: string; method: string; token: string; status: string } | null;
}

/**
 * Ownership verification for the site's owner only — not even an admin,
 * because the payload is the verification token itself. The latest
 * verification row, as the page always showed.
 */
export async function dbSiteVerification(
  id: string,
  viewer: DashboardViewer
): Promise<SiteVerification | null> {
  const user = eligible(viewer);
  if (!user) return null;
  const site = await siteForViewer(id, user, true);
  if (!site) return null;

  const rows = await getDb()
    .select({
      id: siteVerifications.id,
      method: siteVerifications.method,
      token: siteVerifications.token,
      status: siteVerifications.status,
    })
    .from(siteVerifications)
    .where(eq(siteVerifications.siteId, site.id))
    .orderBy(desc(siteVerifications.createdAt))
    .limit(1);
  const verification = rows[0];

  return {
    site: { url: site.url, status: site.status },
    verification: verification
      ? {
          id: verification.id,
          method: verification.method,
          token: verification.token,
          status: verification.status,
        }
      : null,
  };
}

// ---------------------------------------------------------------------------
// Match proposal detail
// ---------------------------------------------------------------------------

export interface MatchDetail {
  userId: string;
  match: {
    id: string;
    status: string;
    match_score: number | null;
    initiated_by: string | null;
    proposed_terms: MatchTerms;
    counter_terms: MatchTerms | null;
    site_a: { id: string; owner_id: string; domain: string };
    site_b: { id: string; owner_id: string; domain: string };
  };
}

/** One link of a proposal, allowlisted out of the stored JSON. */
function matchLink(value: unknown): { target_url: string; anchor_text: string } | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const link = value as Record<string, unknown>;
  if (typeof link.target_url !== "string" || typeof link.anchor_text !== "string") return null;
  return { target_url: link.target_url, anchor_text: link.anchor_text };
}

/**
 * Proposal terms allowlisted out of the stored JSON, so nothing else that
 * ever landed in the column can ride along. Null when the terms are not
 * the shape the match flow writes.
 */
function matchTerms(value: unknown): MatchTerms | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const terms = value as Record<string, unknown>;
  const fromA = matchLink(terms.from_a);
  if (!fromA) return null;
  return {
    from_a: fromA,
    from_b: matchLink(terms.from_b),
    ...(typeof terms.notes === "string" && terms.notes ? { notes: terms.notes } : {}),
  };
}

/**
 * One exchange proposal, only for an owner of one of its two sites. The
 * other owner's domain and page address stay masked until the exchange is
 * accepted (lib/match-flow.ts) — the same payload the old
 * GET /api/matches/[id] returned, now from PostgreSQL. Responding to a
 * proposal keeps its existing write route (Batch C).
 */
export async function dbMatchDetail(
  id: string,
  viewer: DashboardViewer
): Promise<MatchDetail | null> {
  const user = eligible(viewer);
  if (!user || !isUuid(id)) return null;
  const db = getDb();

  const matchRows = await db
    .select({
      id: exchangeMatches.id,
      status: exchangeMatches.status,
      matchScore: exchangeMatches.matchScore,
      initiatedBy: exchangeMatches.initiatedBy,
      proposedTerms: exchangeMatches.proposedTerms,
      counterTerms: exchangeMatches.counterTerms,
      siteAId: exchangeMatches.siteAId,
      siteBId: exchangeMatches.siteBId,
    })
    .from(exchangeMatches)
    .where(eq(exchangeMatches.id, id))
    .limit(1);
  const match = matchRows[0];
  if (!match) return null;

  const siteRows = await db
    .select({ id: sites.id, ownerId: sites.ownerId, domain: sites.domain })
    .from(sites)
    .where(inArray(sites.id, [match.siteAId, match.siteBId]));
  const a = siteRows.find((s) => s.id === match.siteAId);
  const b = siteRows.find((s) => s.id === match.siteBId);
  if (!a || !b || (a.ownerId !== user.id && b.ownerId !== user.id)) return null;

  const proposed = matchTerms(match.proposedTerms);
  if (!proposed) return null;
  const siteA = { owner_id: a.ownerId, domain: a.domain ?? "****" };
  const siteB = { owner_id: b.ownerId, domain: b.domain ?? "****" };

  return {
    userId: user.id,
    match: {
      id: match.id,
      status: match.status,
      match_score: num(match.matchScore),
      initiated_by: match.initiatedBy,
      // The other owner's page address is masked too until acceptance.
      proposed_terms: termsForViewer(proposed, siteA, siteB, user.id, match.status) as MatchTerms,
      counter_terms: termsForViewer(
        matchTerms(match.counterTerms),
        siteA,
        siteB,
        user.id,
        match.status
      ),
      site_a: { id: a.id, owner_id: a.ownerId, domain: domainForViewer(siteA, user.id, match.status) },
      site_b: { id: b.id, owner_id: b.ownerId, domain: domainForViewer(siteB, user.id, match.status) },
    },
  };
}
