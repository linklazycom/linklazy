import { trackCron } from "@/lib/cron-track";
import { NextResponse } from "next/server";
import { requireCron } from "@/lib/cron-auth";
import { sanitizeError } from "@/lib/task-utils";

/**
 * Pings search engines to re-fetch the sitemap. Doesn't guarantee faster
 * indexing, but signals "something changed, come look" instead of waiting
 * for the next scheduled crawl. No database access of its own (only the
 * cron_runs bookkeeping in trackCron).
 *
 * Note: Google retired its public sitemap ping endpoint in 2023 — this now
 * relies on Google Search Console's own crawl schedule, which reads the
 * sitemap URL declared in robots.txt automatically. Bing's ping endpoint
 * is still active as of writing and is included here.
 *
 * Batch F: a failed ping now answers 502 instead of 200, so Admin >
 * Operations shows the job as failing rather than healthy; the provider /
 * network error text is logged sanitized and never returned.
 */
async function handle(request: Request) {
  const denied = requireCron(request);
  if (denied) return denied;

  const siteUrl = (process.env.NEXT_PUBLIC_SITE_URL ?? "https://linklazy.com").replace(/\/+$/, "");
  const sitemapUrl = `${siteUrl}/sitemap.xml`;

  const results: Record<string, string> = {};
  let pinged = false;

  try {
    const bingRes = await fetch(
      `https://www.bing.com/ping?sitemap=${encodeURIComponent(sitemapUrl)}`,
      { signal: AbortSignal.timeout(10_000) }
    );
    pinged = bingRes.ok;
    results.bing = bingRes.ok ? "pinged" : `failed (${bingRes.status})`;
  } catch (e) {
    console.error("ping-search-engines: Bing ping failed:", sanitizeError(e));
    results.bing = "error";
  }

  results.google =
    "skipped — Google retired the public sitemap ping endpoint in 2023; submit the sitemap once in Google Search Console instead";

  return NextResponse.json({ sitemapUrl, results }, { status: pinged ? 200 : 502 });
}

export async function GET(request: Request) {
  return trackCron("ping-search-engines", () => handle(request));
}
