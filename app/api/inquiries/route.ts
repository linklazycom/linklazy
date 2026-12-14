import { NextResponse } from "next/server";
import { and, desc, eq, gt, inArray, isNull, ne, or } from "drizzle-orm";
import { z } from "zod";
import { getGuardUser } from "@/lib/auth/guard";
import { getDb } from "@/lib/db/client";
import { creditsLedger, inquiries, siteUnlocks, sites } from "@/lib/db/schema";
import { maskDomain } from "@/lib/db/queries/public";

const startSchema = z.object({ site_id: z.string().uuid() });

/**
 * Batch C: PG. Gets or creates the single inquiry thread for (site, current
 * user as buyer); idempotent. seller_id always comes from the site row,
 * never the browser, and only an approved listing can be messaged.
 */
export async function POST(request: Request) {
  const { user } = await getGuardUser();
  if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
  if (user.isBanned || user.isSuspended) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  const parsed = startSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: parsed.error.flatten().fieldErrors }, { status: 400 });
  const db = getDb();
  try {
    const [site] = await db.select({ id: sites.id, ownerId: sites.ownerId }).from(sites)
      .where(and(eq(sites.id, parsed.data.site_id), eq(sites.status, "approved"))).limit(1);
    if (!site) return NextResponse.json({ error: "Site not found" }, { status: 404 });
    if (site.ownerId === user.id) return NextResponse.json({ error: "You can't message yourself about your own site" }, { status: 400 });
    const findExisting = () => db.select({ id: inquiries.id }).from(inquiries)
      .where(and(eq(inquiries.siteId, site.id), eq(inquiries.buyerId, user.id))).limit(1);
    const [existing] = await findExisting();
    if (existing) return NextResponse.json({ id: existing.id });
    try {
      const [created] = await db.insert(inquiries).values({ siteId: site.id, buyerId: user.id, sellerId: site.ownerId })
        .returning({ id: inquiries.id });
      return NextResponse.json({ id: created.id });
    } catch {
      // A concurrent first click may have won a unique index; return its thread.
      const [raced] = await findExisting();
      if (raced) return NextResponse.json({ id: raced.id });
      throw new Error("insert failed");
    }
  } catch {
    return NextResponse.json({ error: "Could not start conversation" }, { status: 500 });
  }
}

/** The current user's inquiries (buyer or seller), newest first. */
export async function GET() {
  const { user } = await getGuardUser();
  if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
  const db = getDb();
  try {
    const rows = await db.select({
      id: inquiries.id, site_id: inquiries.siteId, buyer_id: inquiries.buyerId,
      seller_id: inquiries.sellerId, updated_at: inquiries.updatedAt,
    }).from(inquiries)
      .where(or(eq(inquiries.buyerId, user.id), eq(inquiries.sellerId, user.id)))
      .orderBy(desc(inquiries.updatedAt));
    const siteIds = [...new Set(rows.map((i) => i.site_id))];
    const domainBySite = new Map<string, string>();
    if (siteIds.length) {
      const [siteRows, walletRows, quotaRows] = await Promise.all([
        db.select({ id: sites.id, ownerId: sites.ownerId, domain: sites.domain }).from(sites).where(inArray(sites.id, siteIds)),
        db.select({ siteId: siteUnlocks.siteId }).from(siteUnlocks).where(and(
          eq(siteUnlocks.buyerId, user.id), inArray(siteUnlocks.siteId, siteIds),
          or(isNull(siteUnlocks.expiresAt), gt(siteUnlocks.expiresAt, new Date())),
          ne(siteUnlocks.earningStatus, "reversed"))),
        db.select({ siteId: creditsLedger.relatedSiteId }).from(creditsLedger).where(and(
          eq(creditsLedger.userId, user.id), eq(creditsLedger.type, "unlock_spend"),
          inArray(creditsLedger.relatedSiteId, siteIds))),
      ]);
      const unlocked = new Set<string>();
      for (const r of walletRows) unlocked.add(r.siteId);
      for (const r of quotaRows) if (r.siteId) unlocked.add(r.siteId);
      // Real domain only for the owner, a non-banned admin, or an active
      // unlock — messaging a seller for free must not reveal it.
      for (const s of siteRows) {
        const canSee = s.ownerId === user.id || (user.role === "admin" && !user.isBanned) || unlocked.has(s.id);
        domainBySite.set(s.id, canSee ? (s.domain ?? "") : (maskDomain(s.domain) ?? "****"));
      }
    }
    return NextResponse.json({
      inquiries: rows.map((i) => ({
        ...i, updated_at: i.updated_at.toISOString(),
        sites: domainBySite.has(i.site_id) ? { domain: domainBySite.get(i.site_id) } : null,
      })),
    });
  } catch {
    return NextResponse.json({ error: "Could not load your conversations." }, { status: 500 });
  }
}
