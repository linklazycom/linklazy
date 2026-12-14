import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";

/**
 * Batch E3 guards: outreach stays on AdminBolt PG with PG admin
 * re-checks (no RLS), the ported RPC semantics, replay-safe webhook,
 * signed unsubscribe, encrypted provider key and sanitized errors.
 * Source-level, like the Batch C/D/E guards; live PG integration and
 * the webhook smoke are a later batch.
 */
const read = (f: string) => readFileSync(f, "utf8");
function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = path.join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}
const SCOPE = [
  ...walk("app/admin/outreach"),
  ...walk("app/api/admin/outreach"),
  ...walk("app/api/outreach"),
  ...walk("app/unsubscribe"),
  ...walk("app/api/webhooks/saleshandy"),
  ...walk("lib/outreach"),
].filter((f) => /\.tsx?$/.test(f));

test("E3: no Supabase path, RPC or generic proxy anywhere in outreach scope", () => {
  for (const f of SCOPE) {
    const s = read(f);
    assert.doesNotMatch(s, /supabase/i, f);
    assert.doesNotMatch(s, /\.rpc\(|createServiceClient|auth\.getUser/, f);
  }
});

test("E3: admin surfaces re-check the PG role and refuse banned/suspended", () => {
  const db = read("lib/outreach/db-server.ts");
  assert.match(db, /row\.role === "admin" && !row\.isBanned && !row\.isSuspended/);
  assert.match(db, /requireOutreachAdminTx/);
  assert.match(db, /\.for\("update"\)/, "profile row locked in write transactions");
  for (const f of walk("app/api/admin/outreach").filter((x) => x.endsWith(".ts"))) {
    assert.match(read(f), /requireAdmin\(\)/, f);
  }
  for (const f of walk("app/admin/outreach").filter((x) => x.endsWith(".tsx"))) {
    assert.match(read(f), /outreachViewerOk\(user\)/, f);
  }
  // The webhook URL secret is only built after the page gate.
  const page = read("app/admin/outreach/saleshandy/page.tsx");
  assert.ok(page.indexOf("outreachViewerOk") < page.indexOf("loadConnection()"));
});

test("E3: RPC semantics ported, not reinvented", () => {
  const push = read("lib/outreach/push.ts");
  // next contacts: filters, suppression, already-sent, replied, clamp
  assert.match(push, /not exists \(select 1 from public\.outreach_suppressions/);
  assert.match(push, /not exists \(select 1 from public\.outreach_tickets t where t\.contact_id = ct\.id\)/);
  assert.match(push, /limit greatest\(0, least\(coalesce\(/);
  assert.match(push, /pg_try_advisory_lock/, "manual and cron pushes cannot interleave");
  assert.match(push, /onConflictDoNothing\(\)/, "claim stays duplicate-safe");
  assert.match(push, /export async function runOutreachPush\(opts: \{ campaignId\?: string \} = \{\}\)/, "cron signature unchanged");

  const ev = read("lib/outreach/events-server.ts");
  assert.match(ev, /on conflict \(contact_id\) do update/);
  assert.match(ev, /excluded\.kind = 'auto_reply' then t\.kind/);
  assert.match(ev, /t\.status = 'closed' and excluded\.kind <> 'auto_reply' then 'new'/);
  assert.match(ev, /getDb\(\)\.transaction/, "event, ticket, send and suppression are atomic");
  assert.ok(ev.indexOf("notifyAdminOfReply(") > ev.indexOf("Could not record the reply ticket"));

  const db = read("lib/outreach/db-server.ts");
  assert.match(db, /count\(\*\) filter \(where s\.status = 'pushed' and s\.pushed_at < now\(\) - interval '2 days'\) as stuck/);
  assert.match(db, /at time zone 'UTC'\)::date\)::text as day/);
  assert.match(db, /groupBy\(outreachSends\.campaignId, outreachSends\.status\)/, "no 50k-row JS count");
});

test("E3: webhook secret and unsubscribe token stay constant-time and unrevealing", () => {
  const sh = read("lib/outreach/saleshandy-server.ts");
  assert.match(sh, /timingSafeEqual\(a, b\)/);
  assert.match(sh, /createHash\("sha256"\)/, "length leaks nothing");
  assert.match(sh, /encryptSecret\(apiKey, secret\)/, "provider key encrypted at rest, same format");
  assert.doesNotMatch(sh, /console\.(log|error)/, "key and secret are never logged");

  const hook = read("app/api/webhooks/saleshandy/[secret]/route.ts");
  assert.match(hook, /webhookSecretMatches\(conn, secret\)/);
  assert.match(hook, /status: 404/);
  assert.doesNotMatch(hook, /err\.message/, "no DB or payload detail in logs/responses");

  for (const f of ["app/api/outreach/unsubscribe/route.ts", "app/unsubscribe/[token]/page.tsx"]) {
    const s = read(f);
    assert.match(s, /verifyUnsubscribeToken\(secret, parsed, .* \?\? "unknown@invalid\.example"\)/, `${f}: check runs either way`);
  }
  assert.match(read("app/api/outreach/unsubscribe/route.ts"), /checkRateLimit\("outreach_unsubscribe"/);
  assert.match(read("lib/outreach/token.ts"), /timingSafeEqual/);
});

test("E3: import, suppressions and tickets are transactional with duplicate handling", () => {
  const db = read("lib/outreach/db-server.ts");
  assert.ok((db.match(/getDb\(\)\.transaction/g) ?? []).length >= 10);
  assert.ok((db.match(/onConflictDoNothing\(\)/g) ?? []).length >= 4, "email/dedupe duplicates skipped");
  assert.match(db, /validateContactPatch\(body, current\.status\)/, "edit validated against the locked row");
  assert.match(db, /eq\(outreachSuppressions\.reason, "manual"\)/, "only manual suppressions removable");
  assert.match(db, /Math\.min\(maxRows, 20_000\)/, "export bounded");
  assert.doesNotMatch(db, /\.select\(\)\s*\.from/, "explicit field allowlists, never select *");
});
