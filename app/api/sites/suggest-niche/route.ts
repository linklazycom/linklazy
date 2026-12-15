import { NextResponse } from "next/server";
import { z } from "zod";
import { getGuardUser } from "@/lib/auth/guard";
import { scanBuyerSite } from "@/lib/site-scanner";

const schema = z.object({
  url: z.string().trim().refine((v) => /^https?:\/\//.test(v), "Include http:// or https://"),
});

/**
 * POST /api/sites/suggest-niche
 *
 * Same keyword-matching scanner used by the buyer-side scan feature,
 * reused here to auto-suggest a niche when a seller lists a site — they
 * still pick the final value from the dropdown themselves, this just
 * saves them a guess. Doesn't write a buyer_site_scans row (this isn't
 * a buyer scan) and doesn't count against the buyer scan rate limit.
 *
 * Batch E4c: no database access at all — identity comes from the guard
 * (better-auth session + PG profiles), the scan itself is the SSRF-safe
 * fetcher in lib/safe-fetch.ts. The raw page text the scanner extracts
 * is no longer returned to the browser, and scanner/network error text
 * is never shown.
 */
export async function POST(request: Request) {
  const { user } = await getGuardUser();
  if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
  if (user.isBanned || user.isSuspended) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.flatten().fieldErrors }, { status: 400 });
  }

  try {
    const result = await scanBuyerSite(parsed.data.url);
    return NextResponse.json({
      detectedNiche: result.detectedNiche,
      confidence: result.confidence,
      matchedKeywords: result.matchedKeywords,
    });
  } catch {
    return NextResponse.json(
      { error: "Couldn't scan that URL. Check the address is public and reachable, then try again." },
      { status: 422 } // not 502: Cloudflare would replace the JSON body with its own error page
    );
  }
}
