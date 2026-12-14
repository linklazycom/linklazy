import { NextResponse } from "next/server";
import { and, desc, eq } from "drizzle-orm";
import { getGuardUser } from "@/lib/auth/guard";
import { runVerification } from "@/lib/verification";
import { getDb } from "@/lib/db/client";
import { siteVerifications, sites } from "@/lib/db/schema";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Batch C: PG, owner only; only our own check can write verified/failed. */
export async function POST(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { user } = await getGuardUser();
  if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
  if (user.isBanned || user.isSuspended) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  if (!UUID_RE.test(id)) return NextResponse.json({ error: "Not found" }, { status: 404 });
  const db = getDb();
  let site, verification;
  try {
    [site] = await db.select({ id: sites.id, url: sites.url }).from(sites)
      .where(and(eq(sites.id, id), eq(sites.ownerId, user.id))).limit(1);
    if (!site) return NextResponse.json({ error: "Not found" }, { status: 404 });
    [verification] = await db.select({ id: siteVerifications.id, method: siteVerifications.method, token: siteVerifications.token })
      .from(siteVerifications).where(eq(siteVerifications.siteId, id))
      .orderBy(desc(siteVerifications.createdAt)).limit(1);
  } catch {
    return NextResponse.json({ error: "Could not run verification." }, { status: 500 });
  }
  if (!verification) return NextResponse.json({ error: "No verification challenge found" }, { status: 404 });
  if (verification.method === "gsc_oauth") return NextResponse.json({ ok: false, message: "Unsupported verification method." });
  const result = await runVerification(verification.method, site.url, verification.token);
  try {
    await db.update(siteVerifications).set({
      status: result.ok ? "verified" : "failed",
      lastCheckedAt: new Date(), verifiedAt: result.ok ? new Date() : null,
    }).where(eq(siteVerifications.id, verification.id));
  } catch {
    return NextResponse.json({ error: "Could not save the verification result." }, { status: 500 });
  }
  return NextResponse.json(result);
}
