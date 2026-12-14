import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";

/**
 * Batch E4b guards: press releases, opportunities and buyer scan stay on
 * AdminBolt PG with explicit ownership (no RLS), PG admin re-checks,
 * locked money writes, masked listing domains and sanitized errors.
 * Source-level, like the Batch C/D/E2 guards; live PG integration is a
 * later batch.
 */
const read = (f: string) => readFileSync(f, "utf8");
function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = path.join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}
const SCOPE = [
  ...walk("app/(dashboard)/dashboard/press-releases"),
  ...walk("app/admin/press-releases"),
  ...walk("app/api/admin/press-releases"),
  "app/api/press-releases/route.ts",
  "lib/press-release-db.ts",
  "lib/press-release-notify.ts",
  "lib/press-release-flow.ts",
  ...walk("app/(dashboard)/dashboard/opportunities"),
  "app/admin/opportunities/page.tsx",
  ...walk("app/api/opportunities"),
  ...walk("lib/opportunities"),
  ...walk("app/api/buyer-scan"),
  "lib/buyer-scan-db.ts",
  ...walk("app/(dashboard)/dashboard/scan-site"),
].filter((f) => /\.tsx?$/.test(f));

test("E4b: no Supabase path, RPC or auth.admin anywhere in scope", () => {
  for (const f of SCOPE) {
    const s = read(f);
    assert.doesNotMatch(s, /supabase/i, f);
    assert.doesNotMatch(s, /\.rpc\(|auth\.admin\.|auth\.getUser|isDbWritesEnabled/, f);
  }
});

test("E4b: press order is one locked transaction, prices from DB rows, retry-safe", () => {
  const s = read("lib/press-release-db.ts");
  assert.match(s, /\.transaction\(/);
  assert.match(s, /pg_advisory_xact_lock/);
  assert.ok((s.match(/\.for\("update"\)/g) ?? []).length >= 4, "buyer/products/admin/order rows locked");
  assert.match(s, /eq\(pressReleaseProducts\.active, true\)/);
  assert.match(s, /unitPrice: p\.priceAmount/, "item price is the DB row, not the client");
  assert.match(s, /toCents\(p\.priceAmount\)/, "integer-cents total");
  assert.match(s, /DUPLICATE_WINDOW_MS/, "exact retry returns the first order");
  assert.match(s, /eq\(pressReleaseOrders\.userId, userId\)/, "own orders only");
  // Supplier fields never leave through the client read.
  const own = s.slice(s.indexOf("dbOwnPressOrders"), s.indexOf("dbAdminPressQueue"));
  assert.doesNotMatch(own, /supplier|internalNote/);
  assert.match(s, /!row\.isBanned && !row\.isSuspended/, "admin re-check");
  assert.match(read("lib/press-release-notify.ts"), /authUser\.email/);
});

test("E4b: opportunities are own-row scoped, provider keys never selected", () => {
  const d = read("lib/opportunities/db.ts");
  assert.match(d, /eq\(opportunities\.userId, userId\)/);
  assert.match(d, /recheckAdminPg\(adminId\)/);
  assert.doesNotMatch(d, /apiKeyEncrypted|baseUrl/);
  assert.match(d, /\.limit\(5000\)/, "export bounded");
  const s = read("lib/opportunities/server.ts");
  assert.match(s, /eq\(projects\.userId, userId\)/);
  assert.match(s, /\.for\("update"\)/, "project locked for the save");
  assert.match(s, /onConflictDoNothing/);
  assert.match(s, /searchWeb\(/, "provider access stays in lib/api-providers");
  // Usage charging stays with the existing lib/usage exports.
  const route = read("app/api/opportunities/search/route.ts");
  assert.match(route, /chargeUsage/);
  assert.match(route, /refundUsage/);
});

test("E4b: scan keeps SSRF scanner, masked domains, own history, locked limits", () => {
  const d = read("lib/buyer-scan-db.ts");
  assert.match(d, /eq\(buyerSiteScans\.buyerId, buyerId\)/);
  assert.match(d, /pg_advisory_xact_lock/, "rate limit and saved cap cannot race");
  assert.match(d, /eq\(sites\.status, "approved"\)/);
  assert.match(d, /ne\(sites\.ownerId, viewer\.id\)/);
  assert.match(d, /maskDomain\(r\.domain\)/);
  assert.match(d, /ne\(siteUnlocks\.earningStatus, "reversed"\)/, "reversed unlock does not unmask");
  assert.doesNotMatch(d, /ownerId: sites\.ownerId|fullName/, "seller identity not selected");
  const route = read("app/api/buyer-scan/route.ts");
  assert.match(route, /scanBuyerSite/, "safe-fetch scanner preserved");
  assert.match(route, /placeBulkOrderWithWalletPg/, "existing PG money transaction");
  assert.match(route, /error: "unavailable"/, "AI provider error text never leaves the server");
  assert.doesNotMatch(route, /realDomainById[^;]*NextResponse/);
  assert.doesNotMatch(read("app/(dashboard)/dashboard/scan-site/page.tsx"), /owner_id/);
});

test("E4b: no raw DB error messages in API responses", () => {
  for (const f of SCOPE.filter((f) => f.startsWith("app/api") && !f.includes("opportunities/search"))) {
    assert.doesNotMatch(read(f), /error\?\.message|error: error\.message|itemError\.message|insertError/, f);
  }
});
