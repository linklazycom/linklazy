import { NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";
import { getGuardUser } from "@/lib/auth/guard";
import { getDb } from "@/lib/db/client";
import { sites, watchlists } from "@/lib/db/schema";

export const dynamic = "force-dynamic";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Batch A defect closed in Batch C: watch state on AdminBolt PG (identity
 * via getGuardUser()). Guests get watching:false, as before. Only an
 * approved listing can be newly watched, and only its price is read —
 * never the domain or owner.
 */
export async function GET(_request: Request, { params }: { params: Promise<{ siteId: string }> }) {
  const { siteId } = await params;
  const { user } = await getGuardUser();
  if (!user) return NextResponse.json({ authenticated: false, watching: false });
  if (!UUID_RE.test(siteId)) return NextResponse.json({ authenticated: true, watching: false });
  try {
    const [row] = await getDb().select({ id: watchlists.id }).from(watchlists)
      .where(and(eq(watchlists.userId, user.id), eq(watchlists.siteId, siteId))).limit(1);
    return NextResponse.json({ authenticated: true, watching: Boolean(row) });
  } catch {
    return NextResponse.json({ error: "Could not load watchlist state." }, { status: 500 });
  }
}

export async function POST(_request: Request, { params }: { params: Promise<{ siteId: string }> }) {
  const { siteId } = await params;
  const { user } = await getGuardUser();
  if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
  if (user.isBanned || user.isSuspended) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  if (!UUID_RE.test(siteId)) return NextResponse.json({ error: "Site not found" }, { status: 404 });
  try {
    const db = getDb();
    // Baseline for price-drop alerts, exactly as before.
    const [site] = await db.select({ priceAmount: sites.priceAmount }).from(sites)
      .where(and(eq(sites.id, siteId), eq(sites.status, "approved"))).limit(1);
    if (!site) return NextResponse.json({ error: "Site not found" }, { status: 404 });
    await db.insert(watchlists).values({ userId: user.id, siteId, priceAtWatch: site.priceAmount })
      .onConflictDoUpdate({ target: [watchlists.userId, watchlists.siteId], set: { priceAtWatch: site.priceAmount } });
  } catch {
    return NextResponse.json({ error: "Could not add this site to your watchlist." }, { status: 500 });
  }
  return NextResponse.json({ ok: true, watching: true });
}

export async function DELETE(_request: Request, { params }: { params: Promise<{ siteId: string }> }) {
  const { siteId } = await params;
  const { user } = await getGuardUser();
  if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
  if (!UUID_RE.test(siteId)) return NextResponse.json({ ok: true, watching: false });
  try {
    await getDb().delete(watchlists).where(and(eq(watchlists.userId, user.id), eq(watchlists.siteId, siteId)));
  } catch {
    return NextResponse.json({ error: "Could not remove this site from your watchlist." }, { status: 500 });
  }
  return NextResponse.json({ ok: true, watching: false });
}
