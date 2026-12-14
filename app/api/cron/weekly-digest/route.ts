import { trackCron } from "@/lib/cron-track";
import { NextResponse } from "next/server";
import { requireCron } from "@/lib/cron-auth";
import { getFlags } from "@/lib/feature-flags";

// Sequential external calls can take minutes. On AdminBolt there is no
// serverless function timeout, but the panel cron command (curl) must
// allow at least this long, or a killed request looks like a late job.
export const maxDuration = 300;

/**
 * Runs every Friday on the AdminBolt panel schedule (lib/cron-schedule.ts)
 * — protected by CRON_SECRET. Sends one weekly summary per user who has at
 * least one saved search with email_alerts on: their own matches from the
 * past 7 days, plus a fallback "top new listings this week" list if they
 * had no personal matches. This is separate from the daily search-alerts
 * cron.
 *
 * Batch F: AdminBolt PostgreSQL only (lib/db/cron.ts). Errors: sanitized
 * 500 via trackCron.
 */
async function handle(request: Request) {
  const denied = requireCron(request);
  if (denied) return denied;

  // The digest only goes to people with saved searches, so it follows that tool's switch.
  const digestFlags = await getFlags(["feature_tool_saved_searches"]);
  if (digestFlags["feature_tool_saved_searches"] === false) {
    return NextResponse.json({ sent: 0, skipped: "saved searches switched off" });
  }

  const { weeklyDigestPg } = await import("@/lib/db/cron");
  return NextResponse.json(await weeklyDigestPg());
}

export async function GET(request: Request) {
  return trackCron("weekly-digest", () => handle(request));
}
