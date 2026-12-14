import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";

/**
 * Batch E4a guards: usage charging, API providers and the Content
 * Studio stay on AdminBolt PG — one-transaction money with advisory
 * lock/idempotency/exactly-once refund, PG admin re-checks, provider
 * keys masked at most, own documents only, bounded inputs, sanitised
 * errors. Source-level, like the Batch C/D/E guards; live PG
 * integration is a later batch.
 */
const read = (f: string) => readFileSync(f, "utf8");
function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = path.join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}
const SCOPE = [
  ...walk("lib/usage"),
  "lib/db/money/usage.ts",
  "lib/db/usage-content.ts",
  "lib/api-providers.ts",
  "components/admin/api-providers-manager.tsx",
  ...walk("app/admin/usage-pricing"),
  ...walk("app/admin/api-providers"),
  ...walk("app/admin/content-studio"),
  ...walk("app/api/admin/usage-pricing"),
  ...walk("app/api/admin/api-providers"),
  ...walk("app/api/usage"),
  ...walk("app/api/content"),
  "app/(dashboard)/dashboard/content/page.tsx",
].filter((f) => /\.tsx?$/.test(f));

test("E4a: no old database path, RPC dispatch, flag branch or generic proxy in scope", () => {
  for (const f of SCOPE) {
    const s = read(f);
    assert.doesNotMatch(s, /supabase|vercel/i, f);
    assert.doesNotMatch(s, /\.rpc\(|usage_charge_debit|auth\.admin\.|auth\.getUser/, f);
    assert.doesNotMatch(s, /isDbWritesEnabled|isDbReadsEnabled|DB_WRITES/, f);
  }
  // Typed debit/refund, decided from server-side prices only.
  const charge = read("lib/usage/charge.ts");
  assert.match(charge, /usageChargeDebitPg/);
  assert.match(charge, /usageChargeRefundPg/);
  assert.match(charge, /amount: d\.price/);
});

test("E4a: usage money is one transaction with lock, quota, idempotency and exactly-once refund", () => {
  const m = read("lib/db/money/usage.ts");
  assert.match(m, /getDb\(\)\.transaction/);
  assert.match(m, /pg_advisory_xact_lock\(hashtextextended/);
  assert.match(m, /eq\(usageCharges\.idempotencyKey, key\)/);
  assert.match(m, /date_trunc\('day', now\(\) at time zone 'utc'\)/);
  assert.match(m, /inArray\(usageCharges\.status, \["charged", "free"\]\)/);
  assert.match(m, /creditWithFallbackTx\(tx, \{\s+userId,\s+delta: -amount,\s+type: "usage_charge",\s+fallbackType: "admin_adjustment"/);
  assert.match(m, /type: "order_refund",\s+fallbackType: "admin_adjustment"/);
  assert.match(m, /\.for\("update"\)/);
  assert.match(m, /charge\.status === "refunded" \|\| charge\.status === "void"/);
  assert.match(m, /"23505"/, "same-key race for another action is a duplicate, never a second charge");
  assert.doesNotMatch(m, /err\.message\}`|Charge failed: \$\{/, "database error text never reaches a caller");
});

test("E4a: admin surfaces re-check the PG role and refuse banned/suspended", () => {
  const h = read("lib/db/usage-content.ts");
  assert.match(h, /row\.role !== "admin" \|\| row\.isBanned \|\| row\.isSuspended/);
  assert.match(h, /requireAdminTx\(tx, adminId\)/);
  assert.match(h, /assertUsageAdminPg\(adminId\)/);
  for (const f of [
    "app/api/admin/usage-pricing/route.ts",
    "app/api/admin/usage-pricing/refund/route.ts",
    "app/api/admin/api-providers/route.ts",
    "app/api/admin/api-providers/[id]/route.ts",
    "app/api/admin/api-providers/[id]/test/route.ts",
  ]) {
    assert.match(read(f), /requireAdmin\(\)/, f);
  }
  assert.match(read("app/api/admin/api-providers/[id]/test/route.ts"), /assertUsageAdminPg/);
  for (const f of ["app/admin/usage-pricing/page.tsx", "app/admin/api-providers/page.tsx", "app/admin/content-studio/page.tsx"]) {
    assert.match(read(f), /user\.role !== "admin" \|\| user\.isBanned \|\| user\.isSuspended/, f);
  }
});

test("E4a: provider keys are ciphertext at rest and masked at most on the way out", () => {
  const api = read("lib/api-providers.ts");
  assert.match(api, /maskSecret\(decryptSecret/);
  assert.match(api, /const \{ api_key_encrypted, \.\.\.rest \} = row;/);
  assert.match(api, /redactSecret\(res\.text, apiKey\)/, "exact key stripped from provider error bodies");
  assert.match(api, /encodeURIComponent\(secret\)/, "URL-encoded key stripped too");
  const h = read("lib/db/usage-content.ts");
  // Admin logs carry name/adapter/kind or field names only.
  assert.match(h, /api_provider_created.*\{ name: input\.name, adapter: input\.adapter, kind: input\.kind \}/s);
  assert.match(h, /api_provider_updated.*\{ fields: changed \}/s);
  // The admin Content Studio stats never select a key column or document text.
  const stats = h.slice(h.indexOf("getAdminContentStudioPg"));
  assert.doesNotMatch(stats, /apiKeyEncrypted|contentDocuments\.body/);
  for (const f of ["app/api/admin/api-providers/route.ts", "app/api/admin/api-providers/[id]/route.ts"]) {
    const s = read(f);
    assert.match(s, /encryptProviderKey\(/, f);
    assert.match(s, /readJson\(request, 10_000\)/, f);
    assert.doesNotMatch(s, /console\.(log|error)/, f);
  }
});

test("E4a: content documents and project context are own rows only, capped and bounded", () => {
  const h = read("lib/db/usage-content.ts");
  assert.match(h, /eq\(contentDocuments\.userId, userId\)/);
  assert.match(h, /eq\(projects\.userId, userId\)/);
  assert.match(h, /pg_advisory_xact_lock.*content-documents:/s);
  assert.match(h, /DOC_MAX_PER_USER/);
  assert.match(read("app/api/content/documents/route.ts"), /readJson\(request, 120_000\)/);
  assert.match(read("app/api/content/documents/[id]/route.ts"), /Not found\./);
  const gen = read("app/api/content/generate/route.ts");
  assert.match(gen, /readJson\(request, 40_000\)/);
  assert.match(gen, /chargeUsage\(gate\.ctx, def\.action/);
  assert.match(gen, /refundUsage\(charge\.chargeId/);
  assert.match(gen, /isProjectSuspended\(projectId\)/, "a paused project starts no paid work");
  // Only the clean AiUnavailableError message is ever shown; anything else is a fixed string.
  assert.match(gen, /err instanceof AiUnavailableError/);
  assert.match(gen, /The writing assistant is unavailable right now\./);
});

test("E4a: usage pricing writes only the known setting keys, with the admin log", () => {
  const h = read("lib/db/usage-content.ts");
  assert.match(h, /USAGE_SETTING_KEYS\.includes\(r\.key\)/);
  assert.match(h, /usage_pricing_update/);
  assert.match(h, /usage_charge_refund/);
  assert.match(h, /usageChargeRefundTx\(tx, before\.id/, "admin refund and its log commit together");
});
