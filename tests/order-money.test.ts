import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { computeCommission, refundOrderToBuyer, releaseOrderToSeller } from "../lib/order-money.ts";

/**
 * Batch C: escrow moves run in PG transactions (lib/db/money/orders.ts),
 * which unit tests cannot reach without a database — the old fake
 * Supabase client tests tested code that no longer exists. What stays
 * testable here: the pure commission maths, the no-money shortcuts,
 * the flag-off refusal, and source guards that the order routes never
 * go back to Supabase auth/data or raw error messages. Concurrency /
 * idempotency of the transactions themselves needs a PG integration
 * test (see the migration audit, Batch G smoke list).
 */

const order = {
  id: "00000000-0000-0000-0000-000000000001",
  order_type: "paid",
  price_amount: 1950,
  buyer_id: "buyer",
  seller_id: "seller",
  site_id: "site",
};

test("commission: a small order (1950 BDT at 125 BDT/USD) is charged 20%", () => {
  const r = computeCommission(0, 1950, 125);
  assert.equal(r.rate, 20);
  assert.equal(r.commissionAmount, 390);
  assert.equal(r.sellerEarning, 1560);
});

test("commission: tiers follow the monthly USD total", () => {
  assert.equal(computeCommission(60000, 1950, 125).rate, 20); // about 495 USD
  assert.equal(computeCommission(62500, 1950, 125).rate, 15); // about 515 USD
  assert.equal(computeCommission(124000, 1950, 125).rate, 10); // about 1008 USD
});

test("release/refund: exchange orders move no money", async () => {
  const exchange = { ...order, order_type: "exchange", price_amount: null };
  assert.deepEqual(await releaseOrderToSeller(null, exchange), { ok: true });
  assert.deepEqual(await refundOrderToBuyer(null, exchange, "test"), { ok: true });
});

test("release/refund: with DB_WRITES off nothing moves (no Supabase fallback)", async () => {
  const before = { writes: process.env.DB_WRITES, url: process.env.DATABASE_URL };
  delete process.env.DB_WRITES;
  delete process.env.DATABASE_URL;
  try {
    assert.equal((await releaseOrderToSeller(null, order)).ok, false);
    assert.equal((await refundOrderToBuyer(null, order, "test")).ok, false);
  } finally {
    if (before.writes !== undefined) process.env.DB_WRITES = before.writes;
    if (before.url !== undefined) process.env.DATABASE_URL = before.url;
  }
});

const ROUTES = [
  "app/api/orders/route.ts",
  "app/api/orders/[id]/accept-order/route.ts",
  "app/api/orders/[id]/accept/route.ts",
  "app/api/orders/[id]/deliver/route.ts",
  "app/api/orders/[id]/dispute/route.ts",
  "app/api/orders/[id]/messages/route.ts",
  "app/api/orders/[id]/pay/route.ts",
  "app/api/orders/[id]/reject-order/route.ts",
  "app/api/orders/[id]/review/route.ts",
  "app/api/orders/bulk/route.ts",
  "app/api/orders/bulk/pay-wallet/route.ts",
  "app/api/orders/pay-wallet/route.ts",
  "app/api/disputes/[id]/resolve/route.ts",
];

test("order routes: PG only, guard first, no raw errors", () => {
  for (const route of ROUTES) {
    const src = readFileSync(route, "utf8");
    assert.doesNotMatch(src, /@\/lib\/supabase|@supabase\/|auth\.getUser|\.rpc\(/, route);
    assert.doesNotMatch(src, /error\.message|\(err as Error\)\.message/, route);
    assert.match(src, /requireOrderUser/, route);
    // pg is reached lazily, behind the flag check in the guard.
    assert.doesNotMatch(src, /^import .*@\/lib\/db\/(orders|money|client)/m, route);
  }
  for (const lib of ["lib/order-money.ts", "lib/wallet-refund.ts", "lib/db/orders.ts"]) {
    const src = readFileSync(lib, "utf8");
    assert.doesNotMatch(src, /@supabase\/|@\/lib\/supabase/, lib);
  }
});

test("order money: locked rows, masked skipped domains, de-duplicated payments", () => {
  const money = readFileSync("lib/db/money/orders.ts", "utf8");
  assert.match(money, /for\("update"\)/);
  assert.match(money, /domain: masked/);
  assert.match(money, /pg_advisory_xact_lock/);
  const writes = readFileSync("lib/db/orders.ts", "utf8");
  // Seller identity columns are never selected for order writes.
  assert.doesNotMatch(writes, /fullName|displayName|avatarUrl/);
  assert.match(writes, /maskDomain/);
});
