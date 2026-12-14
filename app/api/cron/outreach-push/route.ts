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
 * the Campaigns page. The route stays so a panel job can be added later;
 * recommended, only once the master switch is deliberately ON and the
 * Saleshandy sending window is confirmed: daily "0 13 * * *" UTC (clear of
 * the 02:00-07:00 UTC maintenance jobs and the Friday digest, inside US
 * business hours), calling this URL with "Authorization: Bearer
 * <CRON_SECRET>". Does nothing unless the master switch is ON.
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
