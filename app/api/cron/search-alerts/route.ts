import { trackCron } from "@/lib/cron-track";
import { NextResponse } from "next/server";
import { requireCron } from "@/lib/cron-auth";
import { getFlags } from "@/lib/feature-flags";

// Sequential external calls can take minutes. On AdminBolt there is no
// serverless function timeout, but the panel cron command (curl) must
// allow at least this long, or a killed request looks like a late job.
export const maxDuration = 300;

/**
 * Daily saved-search alerts plus watchlist price-drop alerts, on the
 * AdminBolt panel schedule (lib/cron-schedule.ts) — protected by
 * CRON_SECRET so it can't be triggered by anyone who finds the URL.
 *
 * Batch F: AdminBolt PostgreSQL only (lib/db/cron.ts; the feature switches
 * are PG site_settings). Price drops run even when nobody has a saved
 * search, and a tool an admin switched off sends no email. Errors:
 * sanitized 500 via trackCron.
 */
async function handle(request: Request) {
  const denied = requireCron(request);
  if (denied) return denied;

  const flags = await getFlags(["feature_tool_saved_searches", "feature_tool_watchlist"]);
  const searchesOn = flags["feature_tool_saved_searches"] !== false;
  const watchlistOn = flags["feature_tool_watchlist"] !== false;

  const { searchAlertsPg } = await import("@/lib/db/cron");
  return NextResponse.json(await searchAlertsPg({ searchesOn, watchlistOn }));
}

export async function GET(request: Request) {
  return trackCron("search-alerts", () => handle(request));
}
