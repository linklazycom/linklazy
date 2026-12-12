export const MIN_PLACEMENT_PRICE_USD = 25;
export const SUPPLIER_MARKUP_MULTIPLIER = 1.4;

/** Minimum stored BDT price for a paid placement at the current rate. */
export function minPlacementPriceBdt(bdtPerUsd: number): number {
  const rate = Number.isFinite(bdtPerUsd) && bdtPerUsd > 0 ? bdtPerUsd : 125;
  return Math.ceil(MIN_PLACEMENT_PRICE_USD * rate);
}

export function isValidPlacementPriceBdt(
  priceAmount: number | null | undefined,
  bdtPerUsd: number,
): boolean {
  return priceAmount != null && priceAmount >= minPlacementPriceBdt(bdtPerUsd);
}

/**
 * Supplier-sheet price rule: USD + 40%, rounded to a clean $5 figure,
 * never below the $25 placement floor. High-authority/high-traffic
 * listings can be priced above this baseline during review.
 */
export function supplierPriceToListingUsd(supplierUsd: number): number {
  if (!Number.isFinite(supplierUsd) || supplierUsd <= 0) return MIN_PLACEMENT_PRICE_USD;
  const markedUp = supplierUsd * SUPPLIER_MARKUP_MULTIPLIER;
  const rounded = Math.round(markedUp / 5) * 5;
  return Math.max(MIN_PLACEMENT_PRICE_USD, rounded);
}

export function listingUsdToBdt(listingUsd: number, bdtPerUsd: number): number {
  const rate = Number.isFinite(bdtPerUsd) && bdtPerUsd > 0 ? bdtPerUsd : 125;
  return Math.ceil(listingUsd * rate);
}
