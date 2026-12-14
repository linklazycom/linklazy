import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { getGuardUser } from "@/lib/auth/guard";
import { getDb } from "@/lib/db/client";
import { adminLogs, sites } from "@/lib/db/schema";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Batch C: PG, non-banned admin only; update + admin log in one transaction. */
export async function POST(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { user } = await getGuardUser();
  if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
  if (user.role !== "admin" || user.isBanned) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  if (!UUID_RE.test(id)) return NextResponse.json({ error: "Site not found" }, { status: 404 });
  try {
    const done = await getDb().transaction(async (tx) => {
      const rows = await tx.update(sites).set({ status: "approved", rejectionReason: null, updatedAt: new Date() })
        .where(eq(sites.id, id)).returning({ id: sites.id });
      if (!rows.length) return false;
      await tx.insert(adminLogs).values({ adminId: user.id, action: "site_approved", targetTable: "sites", targetId: id });
      return true;
    });
    if (!done) return NextResponse.json({ error: "Site not found" }, { status: 404 });
  } catch {
    return NextResponse.json({ error: "Could not approve this site." }, { status: 500 });
  }
  return NextResponse.json({ ok: true });
}
