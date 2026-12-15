/**
 * Pure parsing/validation for public browse filter parameters.
 * Query strings are visitor-controlled: non-numeric values are dropped
 * (never passed to SQL as NaN) and numbers are clamped to the range the
 * metric can actually have, so dr_min=9999 or da_max=-5 behave like the
 * nearest sane filter instead of silently emptying or erroring the page.
 */

export const BROWSE_SORTS = [
  "featured",
  "dr",
  "da",
  "traffic",
  "price_asc",
  "price_desc",
  "newest",
] as const;

export type BrowseSort = (typeof BROWSE_SORTS)[number];

/** A known sort key, or undefined (the default ranking) for anything else. */
export function parseBrowseSort(raw: string | undefined): BrowseSort | undefined {
  return (BROWSE_SORTS as readonly string[]).includes(raw ?? "") ? (raw as BrowseSort) : undefined;
}

/** Clamp a numeric filter to [min, max]; non-finite/absent stays absent. */
export function clampFilterNumber(
  value: number | undefined,
  min: number,
  max: number
): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

/** Query-string value -> clamped integer filter, or undefined if unusable. */
export function parseClampedParam(
  raw: string | undefined,
  min: number,
  max: number
): number | undefined {
  if (!raw?.trim()) return undefined;
  return clampFilterNumber(Number(raw), min, max);
}

/** DA/DR are 0-100 scales. */
export const METRIC_MIN = 0;
export const METRIC_MAX = 100;
/** Listing prices are BDT integers; this is far above any real listing. */
export const PRICE_FILTER_MAX = 100_000_000;
