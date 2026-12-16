import { trackCron } from "@/lib/cron-track";
import { NextResponse } from "next/server";
import { requireCron } from "@/lib/cron-auth";

/**
 * RETIRED 2026-12-16. Google ended its public sitemap ping in 2023 and
 * Bing's endpoint now answers 410 Gone (verified live 2026-12-16; our
 * sitemap itself returns 200 and robots.txt declares it, which is the
 * mechanism both engines still read). The AdminBolt panel job is deleted separately
 * and lib/cron-schedule.ts marks this retired, so Operations and the
 * launch checklist never show it late or failing.
 *
 * The route stays only so a stale panel job or bookmark gets an honest
 * answer instead of a 404: it calls no dead endpoint and does not pretend
 * a ping happened. IndexNow would be a separate decision (key file).
 */
async function handle(request: Request) {
  const denied = requireCron(request);
  if (denied) return denied;
  return NextResponse.json(
    { retired: true, detail: "Google and Bing ended sitemap pings; robots.txt declares the sitemap." },
    { status: 410 }
  );
}

export async function GET(request: Request) {
  return trackCron("ping-search-engines", () => handle(request));
}
