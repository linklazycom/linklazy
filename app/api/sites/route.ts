import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { getGuardUser } from "@/lib/auth/guard";
import { siteSubmissionSchema } from "@/lib/validators/site";
import { generateVerificationToken } from "@/lib/verification";
import { fetchDomainRating } from "@/lib/ahrefs";
import { isValidPlacementPriceBdt, MIN_PLACEMENT_PRICE_USD } from "@/lib/pricing";
import { getDb } from "@/lib/db/client";
import { siteSettings, siteVerifications, sites } from "@/lib/db/schema";

/** PG twin of lib/exchange-rate (that module still takes a Supabase client). */
async function bdtPerUsdPg(): Promise<number> {
  const [row] = await getDb().select({ value: siteSettings.value }).from(siteSettings)
    .where(eq(siteSettings.key, "bdt_per_usd")).limit(1);
  const rate = Number(row?.value ?? 125);
  return Number.isFinite(rate) && rate > 0 ? rate : 125;
}

/**
 * Batch C: PG. Seller role, $25 paid-placement floor at the live PG rate,
 * allowlisted submission fields (status/verified metrics can never be set
 * by the seller), site + verification challenge in one transaction.
 */
export async function POST(request: Request) {
  const { user } = await getGuardUser();
  if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
  if (user.isBanned || user.isSuspended) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  if (!(user.role === "seller" || user.role === "both" || user.role === "admin")) {
    return NextResponse.json({ error: "Switch your account to Sell links or Both (Profile settings) to list a site." }, { status: 403 });
  }
  const parsed = siteSubmissionSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: parsed.error.flatten().fieldErrors }, { status: 400 });
  const d = parsed.data;
  const db = getDb();
  let siteId: string;
  try {
    if (d.accepts_paid && !isValidPlacementPriceBdt(d.price_amount, await bdtPerUsdPg())) {
      return NextResponse.json({ error: `Paid placements must be priced at least $${MIN_PLACEMENT_PRICE_USD}.` }, { status: 400 });
    }
    siteId = await db.transaction(async (tx) => {
      const [site] = await tx.insert(sites).values({
        ownerId: user.id, url: d.url, niche: d.niche, language: d.language,
        da: d.da ?? null, pa: d.pa ?? null, dr: d.dr ?? null,
        organicTraffic: d.organic_traffic ?? null, referringDomains: d.referring_domains ?? null,
        totalBacklinks: d.total_backlinks ?? null, indexedPages: d.indexed_pages ?? null,
        postCount: d.post_count ?? null,
        spamScore: d.spam_score === undefined ? null : String(d.spam_score),
        acceptsExchange: d.accepts_exchange, acceptsPaid: d.accepts_paid,
        priceAmount: d.price_amount ?? null, linkType: d.link_type, placement: d.placement,
        turnaroundHours: d.turnaround_hours, guidelines: d.guidelines ?? null,
        payPerViewEnabled: d.pay_per_view_enabled, viewPrice: d.view_price ?? null,
        accessDurationDays: d.access_duration_days ?? null,
      }).returning({ id: sites.id });
      await tx.insert(siteVerifications).values({ siteId: site.id, method: "meta_tag", token: generateVerificationToken() });
      return site.id;
    });
  } catch {
    return NextResponse.json({ error: "Could not submit this site. It may already be listed." }, { status: 500 });
  }
  // Best-effort trusted DR check, awaited as before; cron is the safety net.
  try {
    const result = await fetchDomainRating(d.url);
    if (result.ok && result.domainRating != null) {
      await db.update(sites).set({ drVerified: result.domainRating, drVerifiedAt: new Date(), drCheckStatus: "ok" })
        .where(eq(sites.id, siteId));
    }
  } catch { /* weekly cron retries */ }
  return NextResponse.json({ id: siteId });
}
