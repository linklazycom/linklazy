/**
 * Shared browse display helpers.
 *
 * Listing prices are stored and filtered in BDT: the `price_max` query
 * parameter is always BDT (saved searches, pagination and the database
 * query all depend on that). Currency selection only changes what the
 * filter input shows and accepts, never the submitted unit.
 */
export type DisplayCurrency = "BDT" | "USD";

function safeRate(rate: number): number {
  return Number.isFinite(rate) && rate > 0 ? rate : 125;
}

export function maxPriceLabel(currency: DisplayCurrency): string {
  return currency === "USD" ? "Max price (USD $)" : "Max price (BDT ৳)";
}

/** Canonical BDT query value -> value shown in the input. */
export function bdtFilterToDisplay(
  bdt: string | undefined,
  currency: DisplayCurrency,
  rate: number
): string {
  if (!bdt?.trim()) return "";
  const amount = Number(bdt);
  if (!Number.isFinite(amount)) return "";
  if (currency === "BDT") return String(amount);
  // Two decimals is how USD prices render elsewhere; drop trailing zeros
  // so ৳5,000 at 125 reads 40, not 40.00.
  return String(Math.round((amount / safeRate(rate)) * 100) / 100);
}

/** Value typed in the selected currency -> canonical BDT query value. */
export function displayFilterToBdt(
  display: string,
  currency: DisplayCurrency,
  rate: number
): string {
  if (!display.trim()) return "";
  const amount = Number(display);
  if (!Number.isFinite(amount)) return "";
  return String(Math.round(currency === "USD" ? amount * safeRate(rate) : amount));
}

const trafficFormatter = new Intl.NumberFormat("en-US", {
  notation: "compact",
  maximumFractionDigits: 1,
});

/** The browse-card traffic format, e.g. 42700 -> "42.7K/mo". */
export function formatTrafficPerMonth(traffic: number): string {
  return `${trafficFormatter.format(traffic)}/mo`;
}
