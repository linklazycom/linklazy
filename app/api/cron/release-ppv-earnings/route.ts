import { trackCron } from "@/lib/cron-track";
import { NextResponse } from "next/server";
import { requireCron } from "@/lib/cron-auth";

// Sequential external calls can take minutes. On AdminBolt there is no
// serverless function timeout, but the panel cron command (curl) must
// allow at least this long, or a killed request looks like a late job.
export const maxDuration = 300;

/**
 * Daily job: pay-per-view seller earnings sit as "pending" on site_unlocks
 * for a hold window (admin_settings.ppv_earning_hold_days, default 4 days)
 * before being credited to the seller's wallet. This releases anything
 * past that window that hasn't been reversed by an admin in the meantime.
 * (Pay-per-view is the seller-set wallet charge to unlock listing details,
 * not payment for delivered views.)
 *
 * Batch F: AdminBolt PostgreSQL only. releaseDuePpvEarningsPg
 * (lib/db/money/unlock.ts) does each unlock in its own transaction: the
 * unlock row is locked SELECT ... FOR UPDATE, re-checked still "pending"
 * under that lock (so an overlapping run, a panel retry or an admin
 * reversal can never credit it twice), flipped to "released", and the
 * seller credited through the locked-profile wallet adjustment with its
 * ledger row — claim and credit commit or roll back together, so a failed
 * credit leaves the row "pending" for the next run instead of losing it.
 * Amounts and the seller come from the DB rows, never from the request.
 * A failure to even list the due rows throws and is answered with a
 * sanitized 500 by trackCron. A single row that fails does not fail the
 * run (the rest still release, and it is retried next time), but it is
 * logged sanitized and surfaced here as `failures`, with `ok` false, so
 * a permanently stuck earning cannot pass for a clean run.
 */
async function handle(request: Request) {
  const denied = requireCron(request);
  if (denied) return denied;

  const { releaseDuePpvEarningsPg } = await import("@/lib/db/money/unlock");
  const { released, failures } = await releaseDuePpvEarningsPg();
  return NextResponse.json({ ok: failures === 0, released, failures });
}

export async function GET(request: Request) {
  return trackCron("release-ppv-earnings", () => handle(request));
}
