import { trackCron } from "@/lib/cron-track";
import { NextResponse } from "next/server";
import { requireCron } from "@/lib/cron-auth";
import { runOutreachPush } from "@/lib/outreach/push";
import { sanitizeError } from "@/lib/task-utils";

// Sequential provider calls; the calling cron command must allow minutes.
export const maxDuration = 120;

/**
 * Optional automatic hand-over (Batch 16B-2). This is the one cron route
 * with NO job in the AdminBolt panel (the panel has the other nine — see
 * lib/cron-schedule.ts): the batch is sent with the "Send now" button on
 * the Campaigns page. Do NOT schedule it as part of routine cron work. The
 * route stays so a panel job can be added later, only once the master
 * switch is deliberately ON and the Saleshandy sending window is confirmed.
 * If that day comes, the panel time must be chosen in America/Chicago (the
 * AdminBolt panel timezone, proved 2026-12-15 — see lib/cron-schedule.ts;
 * an earlier version of this comment recommended a UTC expression, which
 * the panel would have run at the wrong hour, so that recommendation is
 * withdrawn and no expression is prescribed here). Pick a Chicago clock
 * time clear of the 02:00-07:00 maintenance jobs and the Friday 12:00
 * digest, inside the intended US sending window in both CST and CDT,
 * calling this URL with "Authorization: Bearer <CRON_SECRET>". Does
 * nothing unless the master switch is ON.
 *
 * Batch F: runOutreachPush is the Batch E3 AdminBolt PostgreSQL
 * implementation (advisory lock, so a manual and a scheduled push can never
 * interleave or hand over the same contact twice). No other database is
 * touched here.
 */
async function handle(request: Request) {
  const denied = requireCron(request);
  if (denied) return denied;
  try {
    const run = await runOutreachPush();
    // "Not ready" (switch off, no campaigns...) is normal, not an error.
    if (!run.ok) return NextResponse.json({ ok: true, skipped: run.error });
    return NextResponse.json({ ok: true, results: run.results });
  } catch (err) {
    console.error("outreach-push cron failed:", sanitizeError(err));
    return NextResponse.json({ error: "Outreach push failed" }, { status: 500 });
  }
}

export async function GET(request: Request) {
  return trackCron("outreach-push", () => handle(request));
}
