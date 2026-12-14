import { trackCron } from "@/lib/cron-track";
import { NextResponse } from "next/server";
import { requireCron } from "@/lib/cron-auth";

// Sequential external calls can take minutes. On AdminBolt there is no
// serverless function timeout, but the panel cron command (curl) must
// allow at least this long, or a killed request looks like a late job.
export const maxDuration = 300;

/**
 * Daily job: for every accepted order, re-fetch the seller's proof_url and
 * confirm the buyer's target_url is still linked from it, using the same
 * checker as the Backlink Monitor (lib/backlinks/check.ts, which fetches
 * seller-supplied URLs through safeFetch). If a link that was previously
 * live disappears, we record it and email the buyer so they have evidence
 * for a dispute if they want one; we don't auto-open a dispute since a
 * temporary CMS hiccup shouldn't trigger one automatically.
 *
 * Only a page that loaded fine and really lacks the link counts as "down".
 * Timeouts, 404/5xx, bot-blocking and pages we could not read leave the
 * order's check state untouched (they used to be reported as a removed link).
 *
 * Batch F: AdminBolt PostgreSQL only (lib/db/cron.ts); buyer addresses come
 * from the better-auth user table. Errors: sanitized 500 via trackCron.
 */
async function handle(request: Request) {
  const denied = requireCron(request);
  if (denied) return denied;

  const { linkCheckerPg } = await import("@/lib/db/cron");
  return NextResponse.json(await linkCheckerPg());
}

export async function GET(request: Request) {
  return trackCron("link-checker", () => handle(request));
}
