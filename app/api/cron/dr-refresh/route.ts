import { trackCron } from "@/lib/cron-track";
import { NextResponse } from "next/server";
import { requireCron } from "@/lib/cron-auth";

// Sequential external calls can take minutes. On AdminBolt there is no
// serverless function timeout, but the panel cron command (curl) must
// allow at least this long, or a killed request looks like a late job.
export const maxDuration = 300;

/**
 * Weekly job: refresh the Ahrefs-verified Domain Rating for approved sites,
 * oldest-checked-first, so every site gets refreshed roughly once a week
 * even as the catalog grows. Runs sequentially with a delay between calls
 * to stay well within Ahrefs' free-endpoint rate limit — this is a batch
 * job, not a live lookup, so a few minutes of runtime is fine.
 *
 * Batch F: AdminBolt PostgreSQL only (lib/db/cron.ts, lazy-imported so the
 * pg driver stays out of the static bundle). A thrown error is recorded as
 * a failed run and answered with a sanitized 500 by trackCron.
 */
async function handle(request: Request) {
  const denied = requireCron(request);
  if (denied) return denied;

  const { drRefreshPg } = await import("@/lib/db/cron");
  return NextResponse.json(await drRefreshPg());
}

export async function GET(request: Request) {
  return trackCron("dr-refresh", () => handle(request));
}
