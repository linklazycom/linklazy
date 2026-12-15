import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  bdtFilterToDisplay,
  displayFilterToBdt,
  formatTrafficPerMonth,
  maxPriceLabel,
} from "../lib/browse-display.ts";

test("max price label follows the selected currency", () => {
  assert.equal(maxPriceLabel("BDT"), "Max price (BDT ৳)");
  assert.equal(maxPriceLabel("USD"), "Max price (USD $)");
});

test("price filter: price_max stays canonical BDT", () => {
  // Existing BDT filter shown converted, underlying query unit unchanged.
  assert.equal(bdtFilterToDisplay("5000", "BDT", 125), "5000");
  assert.equal(bdtFilterToDisplay("5000", "USD", 125), "40");
  assert.equal(bdtFilterToDisplay("3125", "USD", 125), "25");
  // Dollars typed in USD mode submit as BDT, so DB/saved searches agree.
  assert.equal(displayFilterToBdt("40", "USD", 125), "5000");
  assert.equal(displayFilterToBdt("25.50", "USD", 125), "3188");
  assert.equal(displayFilterToBdt("5000", "BDT", 125), "5000");
  assert.equal(displayFilterToBdt("", "USD", 125), "");
  assert.equal(bdtFilterToDisplay(undefined, "USD", 125), "");
  assert.equal(displayFilterToBdt("40", "USD", 0), "5000"); // rate fallback
});

test("traffic: detail uses the browse compact format", () => {
  assert.equal(formatTrafficPerMonth(42700), "42.7K/mo");
  assert.equal(formatTrafficPerMonth(500), "500/mo");
  for (const file of [
    "components/sites/site-card.tsx",
    "app/(marketing)/browse/[id]/site-detail-client.tsx",
    "app/(dashboard)/dashboard/browse/[id]/page.tsx",
  ]) {
    assert.match(readFileSync(file, "utf8"), /formatTrafficPerMonth\(site\.organic_traffic\)/, file);
  }
});

test("browse pages use the currency-aware field, no hard-coded BDT label", () => {
  for (const file of [
    "app/(marketing)/browse/page.tsx",
    "app/(dashboard)/dashboard/browse/page.tsx",
  ]) {
    const source = readFileSync(file, "utf8");
    assert.match(source, /<MaxPriceField defaultValue=\{filters\.price_max\} \/>/, file);
    assert.doesNotMatch(source, /Max price \(BDT/, file);
  }
  const field = readFileSync("components/currency/max-price-field.tsx", "utf8");
  assert.match(field, /type="hidden" name="price_max" value=\{bdt\}/);
});
