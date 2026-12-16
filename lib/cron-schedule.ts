/**
 * The cron routes, which of them the AdminBolt panel actually schedules, and
 * how often each must succeed (Batch 21; AdminBolt in Batch F). Pure, so it
 * is unit-tested (tests/cron-health.test.ts pins the names, schedules and
 * intervals, and checks every route folder is listed and tracked).
 *
 * The panel is the live scheduler — this file cannot create or change a job,
 * and nothing here is proof a job has run (only a cron_runs row is). The
 * panel has EIGHT jobs (ping-search-engines retired 2026-12-16, below);
 * outreach-push is another route and is deliberately
 * not scheduled (the batch is sent with the "Send now" button; see that
 * route for the recommended schedule if it is ever automated).
 *
 * `schedule` is the panel expression, and the AdminBolt panel interprets it
 * in America/Chicago — NOT UTC. Proved 2026-12-15: a temporary every-minute
 * test cron fired and reached the site, and comparing the panel clock with
 * the (UTC) access logs pinned the panel timezone to America/Chicago. So
 * the daily 03:00-07:00 Chicago jobs run 15:00-19:00 Dhaka in winter
 * (CST, UTC-6) and an hour earlier in Dhaka during daylight saving
 * (CDT, UTC-5); the weekly digest is Friday 12:00 Chicago (Saturday 00:00
 * Dhaka in winter). The expressions themselves are unchanged — only this
 * description was wrong. The health check below depends only on
 * intervalHours, so the timezone (and the 23/25-hour DST days) never
 * changes a verdict.
 */

/** Timezone the AdminBolt panel interprets every cron expression in (proved 2026-12-15; access logs are UTC). */
export const CRON_TIMEZONE = "America/Chicago";
export interface CronDef {
  name: string; // folder name under app/api/cron
  label: string;
  intervalHours: number; // how often it should run
  scheduled: boolean; // false = no AdminBolt panel job (manual / external only)
  schedule: string | null; // panel cron expression, interpreted in CRON_TIMEZONE (America/Chicago); null when not scheduled
  /** Retired jobs keep their route and history but are never late/failing. */
  retired?: boolean;
}

export const CRONS: CronDef[] = [
  { name: "search-alerts", label: "Saved-search alerts", intervalHours: 24, scheduled: true, schedule: "0 3 * * *" },
  { name: "link-checker", label: "Exchange link checker", intervalHours: 24, scheduled: true, schedule: "0 4 * * *" },
  { name: "weekly-digest", label: "Weekly digest email", intervalHours: 168, scheduled: true, schedule: "0 12 * * 5" },
  // Retired 2026-12-16: Google ended sitemap pings in 2023 and Bing's
  // endpoint answers 410 Gone (verified live; our sitemap itself is 200).
  // robots.txt declares the sitemap, which is the remaining mechanism.
  // No panel job; the route answers 410 and calls nothing.
  { name: "ping-search-engines", label: "Sitemap ping (retired)", intervalHours: 24, scheduled: false, schedule: null, retired: true },
  { name: "release-ppv-earnings", label: "Release pay-per-view earnings", intervalHours: 24, scheduled: true, schedule: "0 7 * * *" },
  { name: "dr-refresh", label: "Domain Rating refresh", intervalHours: 168, scheduled: true, schedule: "0 2 * * 1" },
  { name: "seller-metrics", label: "Seller metrics", intervalHours: 168, scheduled: true, schedule: "0 3 * * 1" },
  { name: "rollup-link-clicks", label: "Short-link click roll-up", intervalHours: 24, scheduled: true, schedule: "0 5 * * *" },
  { name: "run-tasks", label: "Background tasks & backlink checks", intervalHours: 24, scheduled: true, schedule: "30 4 * * *" },
  { name: "outreach-push", label: "Outreach push (not scheduled)", intervalHours: 24, scheduled: false, schedule: null },
];

export interface CronRunRow {
  name: string;
  last_finished_at: string | null;
  last_ok_at: string | null;
  last_status: string | null;
  last_http: number | null;
  last_duration_ms: number | null;
}

export type CronState = "ok" | "late" | "failing" | "never" | "external" | "retired";

export interface CronHealth {
  def: CronDef;
  state: CronState;
  lastOkAt: string | null;
  lastFinishedAt: string | null;
  detail: string;
}

/** ok = succeeded within 1.5x its interval (+2h grace); failing = the last run answered with an error; late = no recent success. */
export function cronHealth(defs: CronDef[], rows: CronRunRow[], now: Date): CronHealth[] {
  const byName = new Map(rows.map((r) => [r.name, r]));
  return defs.map((def) => {
    const r = byName.get(def.name);
    // A retired job's old cron_runs row (last run failed, then nothing)
    // must not read as failing/late forever in Operations or launch checks.
    if (def.retired) return { def, state: "retired", lastOkAt: r?.last_ok_at ?? null, lastFinishedAt: r?.last_finished_at ?? null, detail: "Retired: Google and Bing ended sitemap pings (Bing answers 410 Gone). robots.txt declares the sitemap." };
    if (!def.scheduled && !r) return { def, state: "external", lastOkAt: null, lastFinishedAt: null, detail: "No AdminBolt panel job; runs only when called manually." };
    if (!r) return { def, state: "never", lastOkAt: null, lastFinishedAt: null, detail: "No run recorded yet." };
    const limitMs = (def.intervalHours * 1.5 + 2) * 3_600_000;
    const okAge = r.last_ok_at ? now.getTime() - new Date(r.last_ok_at).getTime() : Number.POSITIVE_INFINITY;
    let state: CronState = "ok";
    let detail = "Healthy.";
    if (r.last_status === "failed") {
      state = "failing";
      detail = `The last run answered with an error${r.last_http ? ` (HTTP ${r.last_http})` : ""}. Check the AdminBolt server logs for this job.`;
    } else if (okAge > limitMs) {
      state = "late";
      detail = def.scheduled ? "No successful run in the expected time. Check the AdminBolt panel cron jobs." : "No recent run.";
    }
    return { def, state, lastOkAt: r.last_ok_at, lastFinishedAt: r.last_finished_at, detail };
  });
}
