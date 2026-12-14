import { dbApprovedListingCounts, dbApprovedSiteIds } from "@/lib/db/queries/public";

/**
 * Approved-listing counts from AdminBolt PostgreSQL (Batch B).
 *
 * The optional first argument is a compatibility shim only: callers
 * outside Batch B (marketing browse, dashboard browse, sitemap) still
 * pass the legacy database client they happen to hold. It is ignored —
 * the data always comes from PostgreSQL, with no legacy fallback — so
 * those callers keep compiling until their own batch drops the argument.
 * New code should call these with no argument.
 *
 * Counts are SQL aggregates, so no response-size cap can stop the
 * homepage and niche directory at a round number of listings again.
 */
export async function getApprovedListingCounts(_legacyClient?: unknown) {
  void _legacyClient;
  return dbApprovedListingCounts();
}

export async function fetchAllApprovedSiteIds(_legacyClient?: unknown) {
  void _legacyClient;
  return dbApprovedSiteIds();
}
