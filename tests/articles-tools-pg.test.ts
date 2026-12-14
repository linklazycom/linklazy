import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";

/**
 * Batch E4c guards: articles / AI detection / niche coverage / public
 * tools stay on AdminBolt PG with PG admin re-checks, published rules,
 * no domain/seller leak from the tools, and sanitized errors.
 * Source-level, like the Batch C/D/E guards; live PG integration is a
 * later batch. Also pins the remaining-E verification scope (links/bio/
 * projects/backlinks routes, the redirect, their tests) as free of any
 * legacy database path of its own — the shared lib/rate-limit.ts those
 * routes still import is Batch G and deliberately not asserted here.
 */
const read = (f: string) => readFileSync(f, "utf8");
function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = path.join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}
const SCOPE = [
  "lib/db/articles-tools.ts",
  ...walk("app/admin/ai-detection"),
  ...walk("app/admin/articles"),
  ...walk("app/api/articles"),
  ...walk("app/admin/niche-coverage"),
  "app/api/sites/suggest-niche/route.ts",
  ...walk("app/api/tools"),
  ...walk("app/(marketing)/tools"),
  "app/(marketing)/api-docs/page.tsx",
  "app/(marketing)/report-link/page.tsx",
].filter((f) => /\.tsx?$/.test(f));

const VERIFIED_E = [
  "app/(dashboard)/dashboard/links/import/page.tsx",
  "app/api/backlinks/route.ts",
  "app/api/backlinks/import/route.ts",
  "app/api/backlinks/[id]/route.ts",
  "app/api/backlinks/[id]/check/route.ts",
  ...walk("app/api/bio"),
  "app/api/links/route.ts",
  "app/api/links/import/route.ts",
  "app/api/links/[id]/route.ts",
  ...walk("app/api/projects"),
  "app/l/[slug]/route.ts",
  ...readdirSync("tests")
    .filter((f) => /^(analytics-|api-keys|backlink-|bio-rules|link-|project-)/.test(f))
    .map((f) => `tests/${f}`),
].filter((f) => /\.tsx?$/.test(f));

test("E4c: no legacy database path, RPC, browser DB client or generic proxy in scope", () => {
  for (const f of SCOPE) {
    const s = read(f);
    assert.doesNotMatch(s, /supabase|vercel/i, f);
    assert.doesNotMatch(s, /\.rpc\(|auth\.admin\.|auth\.getUser|createServiceClient/, f);
  }
});

test("E4c verification: remaining-E routes/tests hold no legacy path of their own", () => {
  assert.ok(VERIFIED_E.length >= 35, "the verification list did not shrink");
  for (const f of VERIFIED_E) {
    const s = read(f);
    assert.doesNotMatch(s, /supabase|vercel/i, f);
    assert.doesNotMatch(s, /\.rpc\(|auth\.admin\.|createServiceClient/, f);
  }
  // They delegate to the converted PG services, never to a table here.
  for (const f of VERIFIED_E.filter((x) => x.startsWith("app/api/"))) {
    assert.doesNotMatch(read(f), /getDb\(\)|from "@\/lib\/db\/schema"/, f);
  }
});

test("E4c: admin role is re-checked in PG for reads and locked for writes", () => {
  const db = read("lib/db/articles-tools.ts");
  assert.match(db, /row\.role !== "admin" \|\| row\.isBanned \|\| row\.isSuspended/);
  assert.match(db, /\.for\("update"\)/, "write transactions lock the profile row");
  for (const fn of ["createArticlePg", "patchArticlePg", "patchArticleCategoryPg"]) {
    const body = db.slice(db.indexOf(`export async function ${fn}`));
    assert.match(body.slice(0, 300), /transaction\(async \(tx\) => \{\s+await requireAdminTx\(tx, adminId\)/, fn);
  }
  for (const fn of ["dbAdminArticles", "dbAdminArticle", "dbAdminUncategorizedArticles", "dbAdminAiDetectionSettings", "dbAdminNicheCoverage"]) {
    const body = db.slice(db.indexOf(`export async function ${fn}`));
    assert.match(body.slice(0, 300), /isAdminPg\(viewer\)/, fn);
  }
  for (const f of walk("app/api/articles")) {
    assert.match(read(f), /requireAdmin\(\)/, f);
  }
});

test("E4c: published rules — publish time only on publish, kept on edit/unpublish", () => {
  const db = read("lib/db/articles-tools.ts");
  assert.match(db, /publishedAt: d\.status === "published" \? new Date\(\) : null/);
  assert.match(db, /existing\.status !== "published" \|\| existing\.publishedAt === null/);
  assert.match(db, /shouldSetPublishedAt \? new Date\(\) : existing\.publishedAt/);
  assert.match(db, /Article not found", 404/, "a missing article is not a silent ok");
  // Public blog reads stay published-only.
  assert.match(read("lib/db/queries/public.ts"), /eq\(articles\.status, "published"\)/);
});

test("E4c: no blog author/date display is added; author id is never read back", () => {
  const db = read("lib/db/articles-tools.ts");
  assert.doesNotMatch(db, /author_id:|authorName|fullName/);
  for (const f of walk("app/admin/articles")) {
    assert.doesNotMatch(read(f), /author|published_at|publishedAt/i, f);
  }
});

test("E4c: price check selects the price column alone, approved only, limits first", () => {
  const db = read("lib/db/articles-tools.ts");
  const fn = db.slice(db.indexOf("export async function dbToolPriceAmounts"));
  assert.match(fn, /eq\(sites\.status, "approved"\)/);
  assert.match(fn, /isNotNull\(sites\.priceAmount\)/);
  assert.doesNotMatch(fn, /sites\.(domain|url|ownerId|id|adminNotes)/, "no domain/seller field is selected");
  assert.doesNotMatch(fn, /\.limit\(/, "no 1,000-row truncation biasing the statistics");
  const route = read("app/api/tools/price-check/route.ts");
  assert.ok(route.indexOf("gateToolRequest(") < route.indexOf("dbToolPriceAmounts("), "switch + limit before any read");
  const dr = read("app/api/tools/dr/route.ts");
  assert.ok(dr.indexOf("gateToolRequest(") < dr.indexOf("fetchDomainRating("));
  assert.doesNotMatch(dr, /getDb\(\)|sites/, "the DR tool never touches listings");
  // The limiter the tools use is the PostgreSQL one, not lib/rate-limit.ts.
  assert.match(read("lib/growth/server.ts"), /rateLimitEvents/);
  for (const f of walk("app/api/tools")) assert.doesNotMatch(read(f), /lib\/rate-limit/, f);
});

test("E4c: niche counts are a real count; scan payload is an allowlist", () => {
  const db = read("lib/db/articles-tools.ts");
  const fn = db.slice(db.indexOf("export async function dbAdminNicheCoverage"), db.indexOf("/* ------------------------- public price check"));
  assert.match(fn, /count\(\)/);
  assert.match(fn, /\.groupBy\(sites\.niche\)/);
  assert.match(fn, /eq\(sites\.status, "approved"\)/);
  assert.doesNotMatch(fn, /buyerId|maxBudget|resultSiteIds|sites\.(domain|url|ownerId)/);
});

test("E4c: AI-detection reads only its two keys; saves keep the settings allowlist", () => {
  const db = read("lib/db/articles-tools.ts");
  assert.match(db, /inArray\(siteSettings\.key, \[AI_DETECTION_PROVIDERS_KEY, AI_DETECTION_CONFIDENCE_KEY\]\)/);
  assert.doesNotMatch(db, /signup/i, "nothing here can open signup");
  const client = read("app/admin/ai-detection/client.tsx");
  assert.match(client, /fetch\("\/api\/settings"/);
  assert.match(client, /responses\.some\(\(r\) => !r\.ok\)/, "a refused write is not reported as saved");
});

test("E4c: suggest-niche returns no page text and no scanner error text", () => {
  const s = read("app/api/sites/suggest-niche/route.ts");
  assert.doesNotMatch(s, /pageText|err\)\.message|\(err as Error\)/);
  assert.match(s, /user\.isBanned \|\| user\.isSuspended/);
  assert.match(s, /scanBuyerSite/, "the SSRF-safe scanner, not a raw fetch");
  assert.doesNotMatch(s, /\bfetch\(/);
});

test("E4c: database error text never reaches a response", () => {
  for (const f of [...walk("app/api/articles"), ...walk("app/api/tools"), "app/api/sites/suggest-niche/route.ts"]) {
    // The typed ArticlesError (our own fixed messages) is the one allowed pass-through.
    const s = read(f).replace(/.*err instanceof db\.ArticlesError.*\n/g, "");
    assert.doesNotMatch(s, /error: error\.message|error: err\.message|\$\{err/, f);
  }
});
