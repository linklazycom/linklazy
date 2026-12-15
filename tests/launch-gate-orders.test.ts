import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { MAX_BULK_ORDER_SITES, autoOrderSiteCap, capSiteIds } from "../lib/order-limits.ts";

/**
 * 2026-12-15 Product Hunt code-audit launch gates. The money
 * transaction needs a database, so its guards are source-checked here
 * (same pattern as order-money.test.ts); caps are pure and run for real.
 */

test("auto-order cap: blank is the hard cap, never every match", () => {
  assert.equal(MAX_BULK_ORDER_SITES, 10);
  assert.equal(autoOrderSiteCap(undefined), 10);
  assert.equal(autoOrderSiteCap(null), 10);
  assert.equal(autoOrderSiteCap(0), 10);
  assert.equal(autoOrderSiteCap(5), 5);
  assert.equal(autoOrderSiteCap(30), 10);
});

test("capSiteIds: first 10 distinct, order preserved", () => {
  const ids = Array.from({ length: 30 }, (_, i) => `id-${i}`);
  assert.deepEqual(capSiteIds(ids), ids.slice(0, 10));
  assert.deepEqual(capSiteIds(["a", "a", "", "b"]), ["a", "b"]);
});

test("wallet orders: seller notified in tx, budget rechecked on locked prices", () => {
  const money = readFileSync("lib/db/money/orders.ts", "utf8");
  // AFTER UPDATE trigger cannot see an insert already pending acceptance.
  assert.match(money, /tx\.insert\(notifications\)/);
  assert.match(money, /userId: site\.ownerId/);
  assert.match(money, /total \+ site\.priceAmount > input\.maxBudget/);
  assert.match(money, /new Set\(input\.siteIds\)\.size > MAX_BULK_ORDER_SITES/);
  const scan = readFileSync("app/api/buyer-scan/route.ts", "utf8");
  assert.match(scan, /autoOrderSiteCap\(maxSites\)/);
  assert.match(scan, /maxBudget: maxBudget \?\? null/);
  assert.doesNotMatch(scan, /if \(maxSites\) candidates/);
});

test("scan/history/bulk selection never exceeds the bulk API cap", () => {
  const scan = readFileSync("app/(dashboard)/dashboard/scan-site/page.tsx", "utf8");
  assert.match(scan, /filter\(\(s\) => s\.accepts_paid\)\.slice\(0, MAX_SELECT\)/);
  const history = readFileSync("app/(dashboard)/dashboard/scan-site/history/page.tsx", "utf8");
  assert.match(history, /capSiteIds\(s\.result_site_ids\)/);
  const bulk = readFileSync("app/(dashboard)/dashboard/browse/bulk-order/page.tsx", "utf8");
  assert.match(bulk, /const ids = capSiteIds\(/);
});

test("alert/digest emails mask domains like the public site", () => {
  const cron = readFileSync("lib/db/cron.ts", "utf8");
  assert.match(cron, /import \{ maskDomain \} from "\.\/queries\/public"/);
  assert.doesNotMatch(cron, /escapeHtml\((m|s|entry)\.domain\)/);
  assert.doesNotMatch(cron, /Price drop: \$\{entry\.domain\}/);
  assert.equal((cron.match(/maskDomain\((m|s|entry)\.domain\)/g) ?? []).length, 4);
});
