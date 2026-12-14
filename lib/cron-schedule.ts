/**
 * The cron routes, which of them the AdminBolt panel actually schedules, and
 * how often each must succeed (Batch 21; AdminBolt in Batch F). Pure, so it
 * is unit-tested (tests/cron-health.test.ts pins the names, schedules and
 * intervals, and checks every route folder is listed and tracked).
 *
 * The panel is the live scheduler — this file cannot create or change a job,
 * and nothing here is proof a job has run (only a cron_runs row is). The
 * panel has NINE jobs; outreach-push is the tenth route and is deliberately
 * not scheduled (the batch is sent with the "Send now" button; see that
 * route for the recommended schedule if it is ever automated).
 *
 * `schedule` is the intended panel expression in UTC, carried over from the
 * deleted platform cron file so the times are not lost. Confirm the panel
 * jobs really hold these expressions AND that the panel interprets them in
 * UTC before trusting the clock times — the health check below only depends
 * on intervalHours, so a timezone difference shifts the hour, not the
 * verdict.
 */
export interface CronDef {
  name: string; // folder name under app/api/cron
  label: string;
  intervalHours: number; // how often it should run
  scheduled: boolean; // false = no AdminBolt panel job (manual / external only)
  schedule: string | null; // intended panel cron expression, UTC; null when not scheduled
}

export const CRONS: CronDef[] = [
  { name: "search-alerts", label: "Saved-search alerts", intervalHours: 24, scheduled: true, schedule: "0 3 * * *" },
  { name: "link-checker", label: "Exchange link checker", intervalHours: 24, scheduled: true, schedule: "0 4 * * *" },
  { name: "weekly-digest", label: "Weekly digest email", intervalHours: 168, scheduled: true, schedule: "0 12 * * 5" },
  { name: "ping-search-engines", label: "Sitemap ping", intervalHours: 24, scheduled: true, schedule: "0 6 * * *" },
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

export type CronState = "ok" | "late" | "failing" | "never" | "external";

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
