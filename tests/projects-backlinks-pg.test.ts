import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";

/**
 * Batch E2 guards: projects/backlinks/tasks stay on AdminBolt PG with
 * explicit ownership (no RLS), admin role re-checks, bounded imports,
 * safe-fetch checks and sanitized errors. Source-level, like the
 * Batch C/D guards; live PG integration is a later batch.
 */
const read = (f: string) => readFileSync(f, "utf8");
function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = path.join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}
const SCOPE = [
  ...walk("lib/projects"),
  ...walk("lib/backlinks"),
  "lib/tasks.ts",
  ...walk("app/api/projects"),
  ...walk("app/api/backlinks"),
  ...walk("app/api/admin/projects"),
  ...walk("app/api/admin/tasks"),
  ...walk("app/admin/projects"),
  ...walk("app/admin/backlinks"),
  ...walk("app/(dashboard)/dashboard/projects"),
  ...walk("app/(dashboard)/dashboard/backlinks"),
].filter((f) => /\.tsx?$/.test(f));

test("E2: no Supabase path, RPC or generic proxy anywhere in scope", () => {
  for (const f of SCOPE) {
    const s = read(f);
    assert.doesNotMatch(s, /supabase/i, f);
    assert.doesNotMatch(s, /\.rpc\(|auth\.admin\.|auth\.getUser/, f);
  }
});

test("E2: ownership is explicit on project/backlink reads and writes", () => {
  assert.match(read("lib/projects/service.ts"), /eq\(projects\.userId, ctx\.userId\)/);
  assert.match(read("lib/projects/queries.ts"), /eq\(projects\.userId, userId\)/);
  assert.match(read("lib/backlinks/service.ts"), /eq\(backlinks\.userId, ctx\.userId\)/);
  assert.match(read("lib/backlinks/service.ts"), /eq\(projects\.userId, userId\)/, "attached project must be own");
  assert.match(read("lib/backlinks/queries.ts"), /eq\(backlinks\.userId, userId\)/);
  // Check state writes stay scoped to the row owner.
  assert.match(read("lib/backlinks/service.ts"), /eq\(backlinks\.userId, row\.user_id\)/);
  assert.match(read("lib/backlinks/task.ts"), /owner_mismatch/);
});

test("E2: admin surfaces re-check the PG role and refuse banned/suspended", () => {
  const q = read("lib/projects/queries.ts");
  assert.match(q, /recheckAdminPg/);
  assert.match(q, /!row\.isBanned && !row\.isSuspended/);
  for (const f of ["app/api/admin/projects/[id]/route.ts", "app/api/admin/tasks/[id]/route.ts", "app/api/admin/tasks/run/route.ts"]) {
    assert.match(read(f), /requireAdmin\(\)/, f);
    assert.match(read(f), /recheckAdminPg/, f);
  }
  assert.match(read("lib/backlinks/queries.ts"), /recheckAdminPg\(adminId\)/);
});

test("E2: transactions, bounded import, advisory-locked caps", () => {
  assert.match(read("lib/projects/service.ts"), /pg_advisory_xact_lock/);
  assert.match(read("lib/projects/service.ts"), /\.transaction\(/);
  const b = read("lib/backlinks/service.ts");
  assert.match(b, /rows\.slice\(0, IMPORT_MAX_ROWS\)/);
  assert.match(b, /pg_advisory_xact_lock/);
  assert.match(b, /tx\.transaction/, "savepoint per import row");
  assert.match(read("app/api/admin/projects/[id]/route.ts"), /\.transaction\(/);
  assert.match(read("app/api/admin/tasks/[id]/route.ts"), /\.transaction\(/);
});

test("E2: backlink checks keep safe-fetch; task claim is SKIP LOCKED", () => {
  assert.match(read("lib/backlinks/check.ts"), /safeFetch/);
  const t = read("lib/tasks.ts");
  assert.match(t, /skipLocked: true/);
  assert.match(t, /Runner stopped before finishing/, "stale-runner rules preserved");
  assert.match(t, /sanitizeError/);
  for (const name of ["registerTaskHandler", "enqueueTask", "runDueTasks", "TaskRow", "EnqueueInput", "RunSummary"]) {
    assert.ok(t.includes(name), `export ${name} preserved for domain/cron callers`);
  }
});

test("E2: no raw DB error messages in API responses", () => {
  for (const f of SCOPE.filter((f) => f.startsWith("app/api"))) {
    assert.doesNotMatch(read(f), /error: (err|error)\.message|err instanceof Error \? err\.message/, f);
  }
  assert.doesNotMatch(read("lib/tasks.ts"), /sanitizeError\(error/);
});
