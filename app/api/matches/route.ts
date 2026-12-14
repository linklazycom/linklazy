import { NextResponse } from "next/server";
import { and, eq, inArray, or } from "drizzle-orm";
import { getGuardUser } from "@/lib/auth/guard";
import { proposeMatchSchema } from "@/lib/validators/match";
import { computeMatchScore } from "@/lib/match-score";
import { buildProposedTerms, urlBelongsToDomain } from "@/lib/match-flow";
import { getDb } from "@/lib/db/client";
import { exchangeMatches, sites } from "@/lib/db/schema";

/**
 * Batch C: PG with the Batch 7C checks kept explicitly (no RLS): own
 * approved site A, approved exchange-accepting site B owned by someone
 * else, target page on the proposer's own domain, no duplicate open pair.
 */
export async function POST(request: Request) {
  const { user } = await getGuardUser();
  if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
  if (user.isBanned || user.isSuspended) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  const parsed = proposeMatchSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: parsed.error.flatten().fieldErrors }, { status: 400 });
  const input = parsed.data;
  if (input.site_a_id === input.site_b_id) return NextResponse.json({ error: "Pick two different sites" }, { status: 400 });
  const db = getDb();
  try {
    const rows = await db.select({
      id: sites.id, owner_id: sites.ownerId, domain: sites.domain, da: sites.da,
      niche: sites.niche, status: sites.status, accepts_exchange: sites.acceptsExchange,
    }).from(sites).where(inArray(sites.id, [input.site_a_id, input.site_b_id]));
    const siteA = rows.find((s) => s.id === input.site_a_id);
    const siteB = rows.find((s) => s.id === input.site_b_id);
    if (!siteA || siteA.owner_id !== user.id) return NextResponse.json({ error: "You don't own site A" }, { status: 403 });
    if (siteA.status !== "approved") return NextResponse.json({ error: "Your site must be approved before proposing an exchange" }, { status: 400 });
    if (!siteB || siteB.status !== "approved" || !siteB.accepts_exchange) return NextResponse.json({ error: "Target site isn't available for exchange" }, { status: 400 });
    if (siteA.owner_id === siteB.owner_id) return NextResponse.json({ error: "Can't propose an exchange with your own site" }, { status: 400 });
    if (!urlBelongsToDomain(input.my_target_url, siteA.domain ?? "")) {
      return NextResponse.json({ error: { my_target_url: ["Use a page on your own listed site."] } }, { status: 400 });
    }
    const [existing] = await db.select({ id: exchangeMatches.id }).from(exchangeMatches).where(and(
      inArray(exchangeMatches.status, ["proposed", "countered"]),
      or(
        and(eq(exchangeMatches.siteAId, input.site_a_id), eq(exchangeMatches.siteBId, input.site_b_id)),
        and(eq(exchangeMatches.siteAId, input.site_b_id), eq(exchangeMatches.siteBId, input.site_a_id)),
      ))).limit(1);
    if (existing) return NextResponse.json({ error: "There's already an open proposal between these sites" }, { status: 400 });
    const [match] = await db.insert(exchangeMatches).values({
      siteAId: input.site_a_id, siteBId: input.site_b_id, initiatedBy: user.id,
      status: "proposed", matchScore: String(computeMatchScore(siteA, siteB)),
      proposedTerms: buildProposedTerms(input),
    }).returning({ id: exchangeMatches.id });
    return NextResponse.json({ id: match.id });
  } catch {
    return NextResponse.json({ error: "Could not create proposal" }, { status: 500 });
  }
}
