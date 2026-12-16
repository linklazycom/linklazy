import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { CRONS, CRON_TIMEZONE, cronHealth } from "../lib/cron-schedule.ts";

/**
 * Batch F: the AdminBolt panel is the scheduler, so there is no platform cron
 * file in the repo to compare against any more. What can still be pinned here
 * is the intended set — eight panel jobs with their expressions (the panel
 * interprets them in America/Chicago, proved 2026-12-15, not UTC), plus
 * outreach-push deliberately unscheduled — and that every route folder is
 * listed, guarded and tracked. None of this proves a job has run; only a
 * cron_runs row does.
 */
const PANEL_JOBS: Record<string, string> = {
  "search-alerts": "0 3 * * *",
  "link-checker": "0 4 * * *",
  "weekly-digest": "0 12 * * 5",
  "release-ppv-earnings": "0 7 * * *",
  "dr-refresh": "0 2 * * 1",
  "seller-metrics": "0 3 * * 1",
  "rollup-link-clicks": "0 5 * * *",
  "run-tasks": "30 4 * * *",
};

/** Hours between runs for the simple schedules above ("m h * * *" daily, "m h * * d" weekly). */
function intervalOf(schedule: string): number {
  const f = schedule.trim().split(/\s+/);
  assert.equal(f.length, 5, schedule);
  return f[4] === "*" ? 24 : 168;
}

test("cron list is the eight AdminBolt panel jobs plus unscheduled/retired routes", () => {
  assert.equal(CRON_TIMEZONE, "America/Chicago");
  const scheduled = CRONS.filter((c) => c.scheduled);
  assert.deepEqual(
    Object.fromEntries(scheduled.map((c) => [c.name, c.schedule])),
    PANEL_JOBS
  );
  for (const c of scheduled) assert.equal(c.intervalHours, intervalOf(c.schedule!), c.name);
  const unscheduled = CRONS.filter((c) => !c.scheduled);
  assert.deepEqual(unscheduled.map((c) => c.name).sort(), ["outreach-push", "ping-search-engines"]);
  for (const c of unscheduled) assert.equal(c.schedule, null);
  assert.equal(CRONS.find((c) => c.name === "ping-search-engines")!.retired, true);
  assert.equal(new Set(CRONS.map((c) => c.name)).size, CRONS.length, "no duplicate names");
});

test("every cron route folder is listed, and no platform cron file is left", () => {
  const folders = readdirSync(new URL("../app/api/cron", import.meta.url), { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();
  assert.deepEqual(folders, CRONS.map((c) => c.name).sort());
  assert.equal(existsSync(new URL("../vercel.json", import.meta.url)), false);
});

const CRON_FILES = [
  ...CRONS.map((c) => `../app/api/cron/${c.name}/route.ts`),
  "../lib/cron-auth.ts",
  "../lib/cron-schedule.ts",
  "../lib/cron-track.ts",
  "../lib/db/cron.ts",
];
const read = (f: string) => readFileSync(new URL(f, import.meta.url), "utf8");

test("cron routes are all guarded and wrapped with trackCron", () => {
  for (const c of CRONS) {
    const src = read(`../app/api/cron/${c.name}/route.ts`);
    assert.match(src, new RegExp(`trackCron\\("${c.name}"`), c.name);
    assert.match(src, /requireCron\(request\)/, c.name);
    assert.match(src, /export async function GET/, c.name);
    // No second, unguarded entry point.
    assert.doesNotMatch(src, /export async function (POST|PUT|PATCH|DELETE)/, c.name);
  }
});

test("cron code is PostgreSQL only: no old platform, no migration flag, no raw errors", () => {
  for (const f of CRON_FILES) {
    const src = read(f);
    assert.doesNotMatch(src, /supabase|vercel/i, f);
    assert.doesNotMatch(src, /isDbWritesEnabled|DB_WRITES|isDbReadsEnabled|lib\/db\/flag/, f);
    assert.doesNotMatch(src, /\.rpc\(|createServiceClient/, f);
    // DB/provider messages never reach the caller (trackCron sanitizes).
    assert.doesNotMatch(src, /error: (err|error|e)(\.message)?\b|error: [A-Za-z]+Error\.message/, f);
  }
  // Bookkeeping and the money/rollup guarantees stay where the routes say.
  assert.match(read("../lib/cron-track.ts"), /recordCronRunPg/);
  assert.match(read("../lib/db/cron.ts"), /pg_advisory_xact_lock/);
  assert.match(read("../app/api/cron/release-ppv-earnings/route.ts"), /releaseDuePpvEarningsPg/);
  const unlock = read("../lib/db/money/unlock.ts");
  assert.match(unlock, /for\("update", \{ of: siteUnlocks \}\)/);
  assert.match(unlock, /earningStatus !== "pending"/);
});

const now = new Date("2026-11-02T12:00:00Z");
const def = CRONS.find((c) => c.name === "link-checker")!;

test("cron health: ok, late, failing, never, external", () => {
  const row = (over: object) => ({ name: "link-checker", last_finished_at: "2026-11-02T04:05:00Z", last_ok_at: "2026-11-02T04:05:00Z", last_status: "ok", last_http: 200, last_duration_ms: 1000, ...over });
  assert.equal(cronHealth([def], [row({})], now)[0].state, "ok");
  assert.equal(cronHealth([def], [row({ last_ok_at: "2026-10-30T04:00:00Z", last_finished_at: "2026-10-30T04:00:00Z" })], now)[0].state, "late");
  assert.equal(cronHealth([def], [row({ last_status: "failed", last_http: 500 })], now)[0].state, "failing");
  assert.equal(cronHealth([def], [], now)[0].state, "never");
  const outreach = CRONS.find((c) => c.name === "outreach-push")!;
  const external = cronHealth([outreach], [], now)[0];
  assert.equal(external.state, "external");
  assert.match(external.detail, /AdminBolt/);
  // A manual outreach run is reported from its real row, never invented.
  const ran = { name: "outreach-push", last_finished_at: "2026-11-02T13:00:00Z", last_ok_at: "2026-11-02T13:00:00Z", last_status: "ok", last_http: 200, last_duration_ms: 5 };
  assert.equal(cronHealth([outreach], [ran], new Date("2026-11-02T14:00:00Z"))[0].state, "ok");
  // Failing/late advice points at AdminBolt, not a platform we left.
  for (const h of [cronHealth([def], [row({ last_status: "failed", last_http: 502 })], now)[0],
                   cronHealth([def], [row({ last_ok_at: "2026-10-30T04:00:00Z" })], now)[0]]) {
    assert.match(h.detail, /AdminBolt/);
  }
});

test("cron health: weekly jobs get a weekly allowance", () => {
  const weekly = CRONS.find((c) => c.name === "dr-refresh")!;
  const r = { name: "dr-refresh", last_finished_at: "2026-10-27T02:10:00Z", last_ok_at: "2026-10-27T02:10:00Z", last_status: "ok", last_http: 200, last_duration_ms: 5 };
  assert.equal(cronHealth([weekly], [r], now)[0].state, "ok"); // 6 days ago is fine
});

test("price-drop alerts still run when nobody has a saved search", () => {
  // The work lives in lib/db/cron.ts now, not in the route.
  const cron = read("../lib/db/cron.ts");
  const alerts = cron.slice(cron.indexOf("export async function searchAlertsPg"), cron.indexOf("async function checkPriceDropsPg"));
  assert.ok(alerts.indexOf("checkPriceDropsPg()") > alerts.indexOf("for (const search of searches)"), "price drops run after the loop, whatever it found");
  assert.doesNotMatch(alerts, /if \(!searches\.length\) return/, "no early return");
});

test("retired ping job is never late or failing, even with its old failed row", () => {
  const ping = CRONS.find((c) => c.name === "ping-search-engines")!;
  const old = { name: "ping-search-engines", last_finished_at: "2026-12-15T12:00:00Z", last_ok_at: "2026-12-14T12:00:00Z", last_status: "failed", last_http: 502, last_duration_ms: 5 };
  const h = cronHealth([ping], [old], new Date("2027-06-01T00:00:00Z"))[0];
  assert.equal(h.state, "retired");
  assert.equal(h.lastOkAt, "2026-12-14T12:00:00Z"); // history kept, verdict honest
  assert.equal(cronHealth([ping], [], now)[0].state, "retired");
  const route = read("../app/api/cron/ping-search-engines/route.ts");
  assert.doesNotMatch(route, /bing\.com\/ping|fetch\(/, "no dead endpoint is called");
  assert.match(route, /status: 410/);
});
