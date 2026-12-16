import { and, avg, count, desc, eq, gte, ilike, inArray, lte, sql, type SQL } from "drizzle-orm";
import { getDb } from "../client";
import { profiles, reviews, sites } from "../schema";
import { maskDomain } from "./public";
import {
  clampFilterNumber,
  METRIC_MAX,
  METRIC_MIN,
  PRICE_FILTER_MAX,
  type BrowseSort,
} from "@/lib/browse-filters";

export type { BrowseSort };

/**
 * Browse + niche public reads on AdminBolt PostgreSQL (migration Batch 4;
 * Batch G made this the only path — no flag, no legacy fallback).
 * Return shapes mirror the sites_public rows the pages already consume
 * (snake_case fields, ISO date strings, masked domain) so wiring is
 * drop-in. The domain is always masked here; revealing it to the owner,
 * a non-banned admin or a viewer with an active unlock is
 * dbVisibleDomains in ./g-core.
 */

export interface BrowseFilters {
  niche?: string;
  daMin?: number;
  daMax?: number;
  drMin?: number;
  drMax?: number;
  priceMin?: number;
  priceMax?: number;
  linkType?: string;
  exchangeOnly?: boolean;
  /** Free-text search over the niche label. The real domain is never
   *  searched: matching it would let anonymous visitors probe whether a
   *  masked listing is a specific site. */
  search?: string;
  sort?: BrowseSort;
  page?: number;
  pageSize?: number;
}

const browseCols = {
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
};

type BrowseRow = {
  [K in keyof typeof browseCols]: K extends "created_at" ? string | null : unknown;
} & { domain: string; created_at: string | null };

function shapeRows(rows: Record<string, unknown>[]): BrowseRow[] {
  return rows.map((r) => ({
    ...r,
    domain: maskDomain(typeof r.domain === "string" ? r.domain : null) ?? "****",
    created_at: r.created_at instanceof Date ? r.created_at.toISOString() : ((r.created_at as string | null) ?? null),
  })) as BrowseRow[];
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&");
}

/** DR for sorting/filtering: Ahrefs-verified when we have it, else seller-reported. */
export function effectiveDr() {
  return sql`coalesce(${sites.drVerified}, ${sites.dr})`;
}

/** Shared with dashboard browse so the two lists can never rank differently. */
export function browseSortOrder(sort: BrowseSort | undefined) {
  switch (sort) {
    case "da":
      return [desc(sites.isFeatured), sql`${sites.da} desc nulls last`];
    case "dr":
      return [desc(sites.isFeatured), sql`${effectiveDr()} desc nulls last`, sites.id];
    case "traffic":
      return [desc(sites.isFeatured), sql`${sites.organicTraffic} desc nulls last`];
    case "price_asc":
      return [desc(sites.isFeatured), sql`${sites.priceAmount} asc nulls last`];
    case "price_desc":
      return [desc(sites.isFeatured), sql`${sites.priceAmount} desc nulls last`];
    case "newest":
      return [desc(sites.isFeatured), desc(sites.createdAt)];
    default:
      // Current browse order: featured first, then DA high to low.
      return [desc(sites.isFeatured), sql`${sites.da} desc nulls last`];
  }
}

export async function dbBrowseSites(filters: BrowseFilters = {}) {
  const pageSize = clampFilterNumber(filters.pageSize, 1, 100) ?? 12;
  const page = clampFilterNumber(filters.page, 1, 1_000_000) ?? 1;

  const conditions: SQL[] = [eq(sites.status, "approved")];
  if (filters.niche) conditions.push(eq(sites.niche, filters.niche));
  // Clamped here as well as in the page, so no caller can hand SQL a
  // NaN or an out-of-scale metric. DR filters use the verified value
  // when there is one, matching the DR sort and the badge on the card.
  const daMin = clampFilterNumber(filters.daMin, METRIC_MIN, METRIC_MAX);
  const daMax = clampFilterNumber(filters.daMax, METRIC_MIN, METRIC_MAX);
  const drMin = clampFilterNumber(filters.drMin, METRIC_MIN, METRIC_MAX);
  const drMax = clampFilterNumber(filters.drMax, METRIC_MIN, METRIC_MAX);
  const priceMin = clampFilterNumber(filters.priceMin, 0, PRICE_FILTER_MAX);
  const priceMax = clampFilterNumber(filters.priceMax, 0, PRICE_FILTER_MAX);
  if (daMin !== undefined) conditions.push(gte(sites.da, daMin));
  if (daMax !== undefined) conditions.push(lte(sites.da, daMax));
  if (drMin !== undefined) conditions.push(gte(effectiveDr(), drMin));
  if (drMax !== undefined) conditions.push(lte(effectiveDr(), drMax));
  if (priceMin !== undefined) conditions.push(gte(sites.priceAmount, priceMin));
  if (priceMax !== undefined) conditions.push(lte(sites.priceAmount, priceMax));
  if (filters.linkType === "dofollow" || filters.linkType === "nofollow") {
    conditions.push(eq(sites.linkType, filters.linkType));
  }
  if (filters.exchangeOnly) conditions.push(eq(sites.acceptsExchange, true));
  if (filters.search?.trim()) {
    conditions.push(ilike(sites.niche, `%${escapeLike(filters.search.trim())}%`));
  }
  const where = and(...conditions);

  const db = getDb();
  const [rows, totals] = await Promise.all([
    db
      .select(browseCols)
      .from(sites)
      .where(where)
      .orderBy(...browseSortOrder(filters.sort))
      .limit(pageSize)
      .offset((page - 1) * pageSize),
    db.select({ n: count() }).from(sites).where(where),
  ]);

  return { sites: shapeRows(rows), totalCount: Number(totals[0]?.n ?? 0) };
}

/** Niche landing page: case-insensitive exact niche match, DA order. */
export async function dbNicheSites(label: string, page = 1, pageSize = 24) {
  const size = Math.min(100, Math.max(1, pageSize));
  const currentPage = Math.max(1, page);
  const where = and(eq(sites.status, "approved"), ilike(sites.niche, escapeLike(label)));

  const db = getDb();
  const [rows, totals] = await Promise.all([
    db
      .select({
        id: sites.id,
        domain: sites.domain,
        niche: sites.niche,
        da: sites.da,
        dr: sites.dr,
        organic_traffic: sites.organicTraffic,
        price_amount: sites.priceAmount,
        link_type: sites.linkType,
        accepts_exchange: sites.acceptsExchange,
      })
      .from(sites)
      .where(where)
      .orderBy(sql`${sites.da} desc nulls last`)
      .limit(size)
      .offset((currentPage - 1) * size),
    db.select({ n: count() }).from(sites).where(where),
  ]);

  return {
    sites: rows.map((r) => ({ ...r, domain: maskDomain(r.domain) ?? "****" })),
    totalCount: Number(totals[0]?.n ?? 0),
  };
}

/** Seller bylines: always "Verified Seller" — the real name is never selected (Batch A defect, closed in C). */
export async function dbSellerCards(ownerIds: string[]) {
  if (!ownerIds.length) return [];
  const rows = await getDb()
    .select({ id: profiles.id, seller_tier: profiles.sellerTier })
    .from(profiles)
    .where(inArray(profiles.id, ownerIds));
  return rows.map((r) => ({ ...r, display_name: "Verified Seller" }));
}

/** Seller rating aggregates, same shape as lib/seller-ratings. */
export async function dbSellerRatings(ownerIds: string[]) {
  const ratingByOwner = new Map<string, { avg: number; count: number }>();
  if (!ownerIds.length) return ratingByOwner;
  const rows = await getDb()
    .select({ revieweeId: reviews.revieweeId, avgRating: avg(reviews.rating), n: count() })
    .from(reviews)
    .where(inArray(reviews.revieweeId, ownerIds))
    .groupBy(reviews.revieweeId);
  for (const r of rows) {
    ratingByOwner.set(r.revieweeId, { avg: Number(r.avgRating ?? 0), count: Number(r.n) });
  }
  return ratingByOwner;
}

