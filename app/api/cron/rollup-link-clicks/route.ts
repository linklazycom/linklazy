import { trackCron } from "@/lib/cron-track";
import { NextResponse } from "next/server";
import { requireCron } from "@/lib/cron-auth";
import { getLinkLimits } from "@/lib/links/server";

/**
 * Daily job: summarises click logs older than the retention window
 * (admin setting "link_click_retention_days", default 90) into per-day totals
 * and deletes the raw rows, so the click table stays small. Analytics keep
 * working for the old days because they read the summaries too.
 *
 * Batch F: AdminBolt PostgreSQL only. rollupLinkClicksPg (lib/db/cron.ts)
 * is the old database function as plain SQL in one transaction, under an
 * advisory lock so two overlapping runs cannot summarise the same raw rows
 * twice. Errors: sanitized 500 via trackCron (the raw DB message is never
 * returned).
 */
async function handle(request: Request) {
  const denied = requireCron(request);
  if (denied) return denied;

  const limits = await getLinkLimits();
  const { rollupLinkClicksPg } = await import("@/lib/db/cron");
  const rolled = await rollupLinkClicksPg(limits.link_click_retention_days);
  return NextResponse.json({ ok: true, raw_rows_rolled_up: rolled, keep_days: limits.link_click_retention_days });
}

export async function GET(request: Request) {
  return trackCron("rollup-link-clicks", () => handle(request));
}
