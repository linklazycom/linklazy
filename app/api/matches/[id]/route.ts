import { NextResponse } from "next/server";
import { eq, inArray } from "drizzle-orm";
import { getGuardUser } from "@/lib/auth/guard";
import { domainForViewer, termsForViewer, type MatchTerms } from "@/lib/match-flow";
import { getDb } from "@/lib/db/client";
import { exchangeMatches, sites } from "@/lib/db/schema";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** One proposal, only for the owners of its two sites; other domain masked until accepted. */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { user } = await getGuardUser();
  if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
  if (!UUID_RE.test(id)) return NextResponse.json({ error: "Not found" }, { status: 404 });
  const db = getDb();
  try {
    const [match] = await db.select().from(exchangeMatches).where(eq(exchangeMatches.id, id)).limit(1);
    if (!match) return NextResponse.json({ error: "Not found" }, { status: 404 });
    const rows = await db.select({ id: sites.id, owner_id: sites.ownerId, domain: sites.domain })
      .from(sites).where(inArray(sites.id, [match.siteAId, match.siteBId]));
    const a0 = rows.find((s) => s.id === match.siteAId);
    const b0 = rows.find((s) => s.id === match.siteBId);
    if (!a0 || !b0 || (a0.owner_id !== user.id && b0.owner_id !== user.id)) return NextResponse.json({ error: "Not found" }, { status: 404 });
    const a = { ...a0, domain: a0.domain ?? "" };
    const b = { ...b0, domain: b0.domain ?? "" };
    return NextResponse.json({
      userId: user.id,
      match: {
        id: match.id, status: match.status,
        match_score: match.matchScore === null ? null : Number(match.matchScore),
        initiated_by: match.initiatedBy,
        proposed_terms: termsForViewer(match.proposedTerms as MatchTerms, a, b, user.id, match.status),
        counter_terms: termsForViewer(match.counterTerms as MatchTerms | null, a, b, user.id, match.status),
        site_a: { id: a.id, owner_id: a.owner_id, domain: domainForViewer(a, user.id, match.status) },
        site_b: { id: b.id, owner_id: b.owner_id, domain: domainForViewer(b, user.id, match.status) },
      },
    });
  } catch {
    return NextResponse.json({ error: "Could not load this proposal." }, { status: 500 });
  }
}
