import { NextResponse } from "next/server";
import { z } from "zod";
import { readJson } from "@/lib/links/http";
import { dbRecommendationSites } from "@/lib/db/queries/public";
import { scanBuyerSite } from "@/lib/site-scanner";
import { NICHES } from "@/lib/niches";
import { normalizePageInput, pickRecommendations, PUBLIC_RECOMMEND_FLAG, TOOL_LIMITS } from "@/lib/growth/rules";
import { checkGlobalCeiling, gateToolRequest } from "@/lib/growth/server";

const schema = z.object({ url: z.string().max(2048).optional(), manual_niche: z.string().max(80).optional() });

/**
 * Public recommendations (Batch 18): a visitor gives a page address, we read that ONE page (SSRF-safe fetch, keyword matching, no AI),
 * detect the niche, translate it to the listing categories sites are actually stored under (lib/niches.ts), and list up to 5 listed sites in those categories using only fields /browse already shows publicly.
 * A visitor can also pick the niche by hand (then nothing is fetched).
 */
export async function POST(request: Request) {
  const parsed = schema.safeParse(await readJson(request, 4_000));
  if (!parsed.success) return NextResponse.json({ error: "Invalid request." }, { status: 400 });
  const manual = parsed.data.manual_niche && (NICHES as readonly string[]).includes(parsed.data.manual_niche) ? parsed.data.manual_niche : null;
  const pageUrl = parsed.data.url ? normalizePageInput(parsed.data.url) : null;
  if (!manual && !pageUrl) return NextResponse.json({ error: "Enter your website address (for example https://example.com).", niches: NICHES }, { status: 400 });

  let gate;
  try {
    gate = await gateToolRequest(request, { flag: PUBLIC_RECOMMEND_FLAG, bucket: "tool_recommend", perIpHour: TOOL_LIMITS.recommend.perIpHour, perIpDay: TOOL_LIMITS.recommend.perIpDay });
  } catch {
    return NextResponse.json({ error: "Recommendations are unavailable right now." }, { status: 500 });
  }
  if (!gate.ok) return NextResponse.json({ error: gate.response.error }, { status: gate.response.status });

  let niche = manual;
  let confidence = manual ? 100 : 0;
  let matchedKeywords: string[] = [];
  if (!niche && pageUrl) {
    let ceiling;
    try {
      ceiling = await checkGlobalCeiling("tool_recommend", TOOL_LIMITS.recommend.globalDay);
    } catch {
      return NextResponse.json({ error: "Recommendations are unavailable right now." }, { status: 500 });
    }
    if (!ceiling.ok) return NextResponse.json({ error: ceiling.error }, { status: ceiling.status });
    try {
      const scan = await scanBuyerSite(pageUrl);
      niche = scan.detectedNiche;
      confidence = scan.confidence;
      matchedKeywords = scan.matchedKeywords.slice(0, 6);
    } catch {
      return NextResponse.json({ error: "We couldn't read that page. Check the address, or pick your niche below.", niches: NICHES }, { status: 422 }); // not 502: Cloudflare replaces an origin 502 body with its own error page, hiding this message
    }
    if (!niche) return NextResponse.json({ error: "We couldn't tell the niche from that page. Pick it below and we'll show matching sites.", niches: NICHES }, { status: 422 });
  }

  // Public and non-personalized: no viewer identity is read, only
  // approved listings in the categories the chosen/detected niche maps to, and no domain or
  // seller field is selected (Batch B, PostgreSQL).
  let rows;
  let totalInNiche;
  let listingCategories: string[];
  try {
    ({ sites: rows, totalInNiche, listingCategories } = await dbRecommendationSites(niche as string, 30));
  } catch {
    return NextResponse.json({ error: "Recommendations are unavailable right now." }, { status: 500 });
  }
  const sites = pickRecommendations(
    rows.map((s) => ({ id: s.id, niche: s.niche, dr: s.dr ?? null, da: s.da ?? null, price_amount: s.price_amount != null ? Number(s.price_amount) : null, turnaround_hours: s.turnaround_hours ?? null })),
    5
  );
  return NextResponse.json({ ok: true, niche, listingCategories, confidence, matchedKeywords, totalInNiche, sites });
}
