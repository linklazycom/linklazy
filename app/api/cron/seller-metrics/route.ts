import { trackCron } from "@/lib/cron-track";
import { NextResponse } from "next/server";
import { requireCron } from "@/lib/cron-auth";

// Sequential external calls can take minutes. On AdminBolt there is no
// serverless function timeout, but the panel cron command (curl) must
// allow at least this long, or a killed request looks like a late job.
export const maxDuration = 300;

/**
 * Weekly job: recompute trust badges for every seller with at least one
 * order. Runs per-seller in a simple loop (not a giant SQL aggregate) so
 * the numbers stay easy to audit — catalog size here doesn't call for
 * anything fancier yet.
 *
 * Batch F: AdminBolt PostgreSQL only (lib/db/cron.ts). Errors: sanitized
 * 500 via trackCron, recorded as a failed run.
 */
async function handle(request: Request) {
  const denied = requireCron(request);
  if (denied) return denied;

  const { sellerMetricsPg } = await import("@/lib/db/cron");
  return NextResponse.json(await sellerMetricsPg());
}

export async function GET(request: Request) {
  return trackCron("seller-metrics", () => handle(request));
}
