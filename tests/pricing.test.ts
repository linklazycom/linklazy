import test from "node:test";
import assert from "node:assert/strict";
import {
  isValidPlacementPriceBdt,
  listingUsdToBdt,
  minPlacementPriceBdt,
  supplierPriceToListingUsd,
} from "@/lib/pricing";

test("minimum placement price tracks the USD/BDT rate", () => {
  assert.equal(minPlacementPriceBdt(125), 3125);
  assert.equal(minPlacementPriceBdt(130), 3250);
  assert.equal(isValidPlacementPriceBdt(3124, 125), false);
  assert.equal(isValidPlacementPriceBdt(3125, 125), true);
});

test("supplier prices get 40% markup, $5 rounding and $25 floor", () => {
  assert.equal(supplierPriceToListingUsd(5), 25);
  assert.equal(supplierPriceToListingUsd(15), 25);
  assert.equal(supplierPriceToListingUsd(25), 35);
  assert.equal(supplierPriceToListingUsd(40), 55);
  assert.equal(supplierPriceToListingUsd(100), 140);
  assert.equal(listingUsdToBdt(25, 125), 3125);
});
