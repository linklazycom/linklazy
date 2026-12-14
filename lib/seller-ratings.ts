import { avg, count, inArray } from "drizzle-orm";
import { getDb } from "@/lib/db/client";
import { reviews } from "@/lib/db/schema";

export interface SellerRating {
  avg: number;
  count: number;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Batch-computes average rating + review count for a set of seller ids in
 * one PostgreSQL aggregate, so listing pages (Browse Sites, bulk order)
 * can show a seller's rating next to each site without an N+1 query per
 * card. Only rating aggregates leave this module — never a seller name,
 * avatar or review body.
 *
 * There's no stored aggregate-rating column on `profiles` today — this
 * computes it from the `reviews` table on each request. Fine at current
 * scale (one query, reviews for a page of ~20-40 owners); if the reviews
 * table grows large, this is the first place to add a cached column.
 *
 * Compatibility: callers outside Batch B still pass a legacy database
 * client first (`getSellerRatings(client, ids)`). That argument is
 * ignored and the data always comes from PostgreSQL; new code should
 * call `getSellerRatings(ids)`.
 */
export async function getSellerRatings(ownerIds: string[]): Promise<Map<string, SellerRating>>;
export async function getSellerRatings(
  legacyClient: unknown,
  ownerIds: string[],
): Promise<Map<string, SellerRating>>;
export async function getSellerRatings(
  clientOrIds: unknown,
  maybeIds?: string[],
): Promise<Map<string, SellerRating>> {
  const ids = Array.isArray(clientOrIds) ? clientOrIds : (maybeIds ?? []);
  // A non-UUID id would make PostgreSQL reject the whole query; drop
  // malformed ids instead of failing the listing page.
  const ownerIds = [...new Set(ids.filter((id) => typeof id === "string" && UUID_RE.test(id)))];
  const ratingByOwner = new Map<string, SellerRating>();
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
