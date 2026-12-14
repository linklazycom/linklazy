import { and, asc, count, desc, eq, inArray, sql } from "drizzle-orm";
import { getDb } from "../client";
import { pressReleaseProducts, profiles, reviews, sites, testimonials } from "../schema";
import { maskDomain } from "./public";
import { getUnlockedSiteIdsForSites } from "@/lib/unlocked-sites";

/**
 * Batch G core (part 2): the last public page reads on AdminBolt
 * PostgreSQL — browse unlock visibility, press-release packages, the
 * public seller profile and published testimonials. PostgreSQL only, no
 * flag and no legacy fallback.
 *
 * There is no RLS and no sites_public / public_profile_cards view in
 * front of these queries, so every rule those views enforced is explicit
 * here, with field-by-field allowlists (never a row spread):
 *
 *   - Listings are always `approved`, press packages `active`,
 *     testimonials published WITH confirmed consent (the old RLS rule).
 *   - A real domain leaves this module only for the listing's owner, a
 *     non-banned admin, or a viewer with an active unlock (unexpired,
 *     not reversed PPV wallet unlock, or a legacy quota unlock — see
 *     lib/unlocked-sites.ts). Deliberately stricter than the old view,
 *     which also let order parties see the identity on public pages;
 *     order pages do their own party check, as in site-detail.ts.
 *     Listing rows are masked before they leave the query layer, and
 *     the reveal query selects the real domain only for the listings
 *     the viewer may identify.
 *   - Seller identity: the real name / avatar columns are never
 *     selected. A seller is always "Verified Seller" with no avatar.
 *
 * Return shapes mirror the snake_case rows the pages already consume.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The slice of getGuardUser() this module needs. */
export interface PublicViewer {
  id: string;
  role: string;
  isBanned: boolean;
}

/** Drizzle returns numeric columns as strings; the pages expect numbers. */
function num(value: string | number | null): number | null {
  if (value === null) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/**
 * Real domains for the listings on one page that this viewer may
 * identify (owner / non-banned admin / active unlock), keyed by site id.
 * Listings not in the map stay masked — this query never selects their
 * real domain.
 * Signed out, or nothing revealable, is an empty map with no query for
 * the domain column at all.
 */
export async function dbVisibleDomains(
  viewer: PublicViewer | null,
  page: { id: string; owner_id: string }[],
): Promise<Map<string, string>> {
  const domains = new Map<string, string>();
  if (!viewer || !UUID_RE.test(viewer.id) || !page.length) return domains;

  const isAdmin = viewer.role === "admin" && !viewer.isBanned;
  const unlocked = isAdmin
    ? new Set<string>()
    : await getUnlockedSiteIdsForSites(viewer.id, page.map((s) => s.id));
  const revealIds = page
    .filter((s) => isAdmin || s.owner_id === viewer.id || unlocked.has(s.id))
    .map((s) => s.id)
    .filter((id) => UUID_RE.test(id));
  if (!revealIds.length) return domains;

  const rows = await getDb()
    .select({ id: sites.id, domain: sites.domain })
    .from(sites)
    // Approved only, matching the pages that call this: a non-approved
    // listing can never be identified through a public list, even by
    // its owner or an admin (their own pages do that check themselves).
    .where(and(eq(sites.status, "approved"), inArray(sites.id, revealIds)));
  for (const r of rows) if (r.domain) domains.set(r.id, r.domain);
  return domains;
}

/** Active press-release packages, in the admin-set order. */
export async function dbPressReleaseProducts() {
  const rows = await getDb()
    .select({
      id: pressReleaseProducts.id,
      name: pressReleaseProducts.name,
      description: pressReleaseProducts.description,
      category: pressReleaseProducts.category,
      price_amount: pressReleaseProducts.priceAmount,
      outlet_count: pressReleaseProducts.outletCount,
      domain_authority: pressReleaseProducts.domainAuthority,
      monthly_visitors: pressReleaseProducts.monthlyVisitors,
      featured: pressReleaseProducts.featured,
    })
    .from(pressReleaseProducts)
    .where(eq(pressReleaseProducts.active, true))
    .orderBy(asc(pressReleaseProducts.sortOrder), pressReleaseProducts.id);
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    description: r.description,
    category: r.category,
    price_amount: num(r.price_amount) ?? 0,
    outlet_count: r.outlet_count,
    domain_authority: r.domain_authority,
    monthly_visitors: r.monthly_visitors,
    featured: r.featured,
  }));
}

/**
 * Testimonials published with the person's confirmed permission — both
 * legs explicit, as the old row-level policy had them, so an unpublished
 * or unconsented quote cannot reach a page even if a row is mis-set.
 * source_note / created_by are never selected.
 */
export async function dbPublishedTestimonials(limit = 6) {
  const size = Number.isFinite(limit) ? Math.min(50, Math.max(1, Math.floor(limit))) : 6;
  return getDb()
    .select({
      id: testimonials.id,
      author_name: testimonials.authorName,
      author_role: testimonials.authorRole,
      author_site: testimonials.authorSite,
      quote: testimonials.quote,
    })
    .from(testimonials)
    .where(and(eq(testimonials.isPublished, true), eq(testimonials.consentConfirmed, true)))
    .orderBy(asc(testimonials.sortOrder), desc(testimonials.createdAt))
    .limit(size);
}

export interface PublicProfile {
  id: string;
  bio: string | null;
  country: string | null;
  role: string;
  seller_tier: string | null;
  completion_rate: number | null;
  avg_response_hours: number | null;
  dispute_rate: number | null;
  completed_order_count: number;
}

export interface PublicReview {
  id: string;
  rating: number;
  comment: string | null;
  created_at: string;
}

/**
 * The public profile card + its reviews. Null for a malformed or missing
 * id, so the page answers 404 either way. The real name and avatar
 * columns are not selected at all — the page always shows
 * "Verified Seller". Reviews carry no reviewer id.
 */
export async function dbPublicProfile(
  id: string,
): Promise<{ profile: PublicProfile; reviews: PublicReview[] } | null> {
  if (!UUID_RE.test(id)) return null;
  const db = getDb();
  const [row] = await db
    .select({
      id: profiles.id,
      bio: profiles.bio,
      country: profiles.country,
      role: profiles.role,
      seller_tier: profiles.sellerTier,
      completion_rate: profiles.completionRate,
      avg_response_hours: profiles.avgResponseHours,
      dispute_rate: profiles.disputeRate,
      completed_order_count: profiles.completedOrderCount,
    })
    .from(profiles)
    .where(eq(profiles.id, id))
    .limit(1);
  if (!row) return null;

  const reviewRows = await db
    .select({
      id: reviews.id,
      rating: reviews.rating,
      comment: reviews.comment,
      created_at: reviews.createdAt,
    })
    .from(reviews)
    .where(eq(reviews.revieweeId, id))
    .orderBy(desc(reviews.createdAt), reviews.id)
    .limit(50);

  return {
    profile: {
      id: row.id,
      bio: row.bio,
      country: row.country,
      role: row.role,
      seller_tier: row.seller_tier,
      completion_rate: num(row.completion_rate),
      avg_response_hours: num(row.avg_response_hours),
      dispute_rate: num(row.dispute_rate),
      completed_order_count: row.completed_order_count ?? 0,
    },
    reviews: reviewRows.map((r) => ({
      id: r.id,
      rating: r.rating,
      comment: r.comment,
      created_at: r.created_at.toISOString(),
    })),
  };
}

/**
 * One page of a seller's approved listings for the public profile, in
 * the browse order (featured first, then DA). Domains are masked here;
 * `visibleDomains` carries the real one only for listings this viewer
 * may identify (see dbVisibleDomains).
 */
export async function dbSellerApprovedSites(
  ownerId: string,
  viewer: PublicViewer | null,
  page = 1,
  pageSize = 10,
) {
  const size = Math.min(100, Math.max(1, pageSize));
  const currentPage = Math.max(1, page);
  if (!UUID_RE.test(ownerId)) {
    return { sites: [], visibleDomains: new Map<string, string>(), totalCount: 0 };
  }
  const where = and(eq(sites.ownerId, ownerId), eq(sites.status, "approved"));
  const db = getDb();
  const [rows, totals] = await Promise.all([
    db
      .select({
        id: sites.id,
        owner_id: sites.ownerId,
        domain: sites.domain,
        niche: sites.niche,
        da: sites.da,
        dr: sites.dr,
        dr_verified: sites.drVerified,
        organic_traffic: sites.organicTraffic,
        price_amount: sites.priceAmount,
        link_type: sites.linkType,
        accepts_exchange: sites.acceptsExchange,
        accepts_paid: sites.acceptsPaid,
        pay_per_view_enabled: sites.payPerViewEnabled,
        view_price: sites.viewPrice,
        is_featured: sites.isFeatured,
        created_at: sites.createdAt,
      })
      .from(sites)
      .where(where)
      .orderBy(desc(sites.isFeatured), sql`${sites.da} desc nulls last`, sites.id)
      .limit(size)
      .offset((currentPage - 1) * size),
    db.select({ n: count() }).from(sites).where(where),
  ]);

  // Mask before anything leaves this module, then reveal only the
  // listings this viewer may identify.
  const masked = rows.map((r) => ({
    id: r.id,
    owner_id: r.owner_id,
    domain: maskDomain(r.domain) ?? "****",
    niche: r.niche,
    da: r.da,
    dr: r.dr,
    dr_verified: r.dr_verified,
    organic_traffic: r.organic_traffic,
    price_amount: r.price_amount,
    link_type: r.link_type,
    accepts_exchange: r.accepts_exchange,
    accepts_paid: r.accepts_paid,
    pay_per_view_enabled: r.pay_per_view_enabled,
    view_price: r.view_price,
    is_featured: r.is_featured,
    created_at: r.created_at?.toISOString() ?? null,
  }));
  const visibleDomains = await dbVisibleDomains(viewer, masked);
  return { sites: masked, visibleDomains, totalCount: Number(totals[0]?.n ?? 0) };
}
