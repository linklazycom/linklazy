import { NextResponse } from "next/server";
import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { getGuardUser } from "@/lib/auth/guard";
import { acceptTermsSchema, counterSchema } from "@/lib/validators/match";
import { applyCounter, checkResponder, resolveAcceptTerms, type MatchTerms } from "@/lib/match-flow";
import { getDb } from "@/lib/db/client";
import { exchangeMatches, orders, sites } from "@/lib/db/schema";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const respondSchema = z.object({
  action: z.enum(["accept", "reject", "counter"]),
  counter: counterSchema.optional(),
  accept_terms: acceptTermsSchema.optional(),
});
const conflict = () => NextResponse.json({ error: "This proposal just changed. Refresh and try again." }, { status: 409 });

/**
 * Batch C: PG. Ownership/state checks as in Batch 7C; every transition is
 * status-guarded, and accepting claims the proposal and creates both
 * exchange orders in ONE transaction (the old claim/create/undo dance is
 * no longer needed — a failure rolls everything back).
 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id: matchId } = await params;
  const { user } = await getGuardUser();
  if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
  if (user.isBanned || user.isSuspended) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  if (!UUID_RE.test(matchId)) return NextResponse.json({ error: "Not found" }, { status: 404 });
  const db = getDb();
  try {
    const [match] = await db.select().from(exchangeMatches).where(eq(exchangeMatches.id, matchId)).limit(1);
    if (!match) return NextResponse.json({ error: "Not found" }, { status: 404 });
    const rows = await db.select({
      id: sites.id, owner_id: sites.ownerId, domain: sites.domain, status: sites.status,
      accepts_exchange: sites.acceptsExchange, turnaround_hours: sites.turnaroundHours,
    }).from(sites).where(inArray(sites.id, [match.siteAId, match.siteBId]));
    const siteA = rows.find((s) => s.id === match.siteAId);
    const siteB = rows.find((s) => s.id === match.siteBId);
    if (!siteA || !siteB) return NextResponse.json({ error: "Not found" }, { status: 404 });
    const check = checkResponder({ status: match.status, initiated_by: match.initiatedBy }, user.id, siteA.owner_id, siteB.owner_id);
    if (!check.ok) return NextResponse.json({ error: check.error }, { status: check.status });
    const parsed = respondSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return NextResponse.json({ error: parsed.error.flatten().fieldErrors }, { status: 400 });
    const { action, counter, accept_terms } = parsed.data;
    const current = (match.counterTerms ?? match.proposedTerms) as MatchTerms;
    const ownDomain = (check.side === "a" ? siteA.domain : siteB.domain) ?? "";
    const guardedWhere = and(eq(exchangeMatches.id, matchId), eq(exchangeMatches.status, match.status));

    if (action === "reject") {
      const data = await db.update(exchangeMatches).set({ status: "rejected", updatedAt: new Date() })
        .where(guardedWhere).returning({ id: exchangeMatches.id });
      return data.length ? NextResponse.json({ ok: true }) : conflict();
    }
    if (action === "counter") {
      if (!counter) return NextResponse.json({ error: "Counter terms required" }, { status: 400 });
      const countered = applyCounter(current, check.side, counter, ownDomain);
      if (!countered.ok) return NextResponse.json({ error: countered.error }, { status: 400 });
      const data = await db.update(exchangeMatches)
        .set({ status: "countered", counterTerms: countered.terms, initiatedBy: user.id, updatedAt: new Date() })
        .where(guardedWhere).returning({ id: exchangeMatches.id });
      return data.length ? NextResponse.json({ ok: true }) : conflict();
    }

    if (siteA.status !== "approved" || siteB.status !== "approved" || !siteA.accepts_exchange || !siteB.accepts_exchange) {
      return NextResponse.json({ error: "One of the sites is no longer available for exchange" }, { status: 400 });
    }
    const resolved = resolveAcceptTerms(current, check.side, accept_terms, ownDomain);
    if (!resolved.ok) return NextResponse.json({ error: resolved.error }, { status: 400 });
    if (!resolved.terms.from_a || !resolved.terms.from_b) return NextResponse.json({ error: "This proposal is incomplete." }, { status: 400 });
    const terms = { ...resolved.terms, from_a: resolved.terms.from_a, from_b: resolved.terms.from_b };
    const now = Date.now();
    const result = await db.transaction(async (tx) => {
      const claimed = await tx.update(exchangeMatches)
        .set({ status: "accepted", updatedAt: new Date(), ...(resolved.filled ? { counterTerms: terms } : {}) })
        .where(guardedWhere).returning({ id: exchangeMatches.id });
      if (!claimed.length) return null;
      const [orderForA] = await tx.insert(orders).values({
        buyerId: siteA.owner_id, sellerId: siteB.owner_id, siteId: siteB.id, buyerSiteId: siteA.id,
        orderType: "exchange", status: "in_progress", targetUrl: terms.from_a.target_url,
        anchorText: terms.from_a.anchor_text, notes: terms.notes ?? null,
        deadlineAt: new Date(now + (siteB.turnaround_hours ?? 48) * 3600 * 1000),
      }).returning({ id: orders.id });
      const [orderForB] = await tx.insert(orders).values({
        buyerId: siteB.owner_id, sellerId: siteA.owner_id, siteId: siteA.id, buyerSiteId: siteB.id,
        orderType: "exchange", status: "in_progress", targetUrl: terms.from_b.target_url,
        anchorText: terms.from_b.anchor_text, notes: terms.notes ?? null,
        deadlineAt: new Date(now + (siteA.turnaround_hours ?? 48) * 3600 * 1000),
      }).returning({ id: orders.id });
      await tx.update(exchangeMatches)
        .set({ resultingOrderA: orderForB.id, resultingOrderB: orderForA.id })
        .where(eq(exchangeMatches.id, matchId));
      return [orderForA.id, orderForB.id];
    });
    if (!result) return conflict();
    return NextResponse.json({ ok: true, orderIds: result });
  } catch {
    return NextResponse.json({ error: "Could not update this proposal. Please try again." }, { status: 500 });
  }
}
