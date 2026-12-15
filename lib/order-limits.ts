/**
 * Shared bulk / auto-order site cap. The bulk API schemas accept at most
 * 10 site ids, so scan pre-selection, scan-history links and auto-order
 * must never hand them more — and a blank auto-order max_sites means
 * this cap, not "every paid match in the scan".
 */
export const MAX_BULK_ORDER_SITES = 10;

/** Effective auto-order cap: blank/invalid -> the hard cap, never above it. */
export function autoOrderSiteCap(maxSites?: number | null): number {
  if (maxSites == null || !Number.isFinite(maxSites) || maxSites < 1) {
    return MAX_BULK_ORDER_SITES;
  }
  return Math.min(Math.floor(maxSites), MAX_BULK_ORDER_SITES);
}

/** First `cap` distinct ids, order preserved. */
export function capSiteIds(ids: string[], cap: number = MAX_BULK_ORDER_SITES): string[] {
  return [...new Set(ids.filter(Boolean))].slice(0, Math.max(0, cap));
}
