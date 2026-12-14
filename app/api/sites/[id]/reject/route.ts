import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { getGuardUser } from "@/lib/auth/guard";
import { getDb } from "@/lib/db/client";
import { adminLogs, sites } from "@/lib/db/schema";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const bodySchema = z.object({ reason: z.string().trim().max(500).nullable().optional() });

/** Batch C: PG, non-banned admin only; update + admin log in one transaction. */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { user } = await getGuardUser();
  if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
  if (user.role !== "admin" || user.isBanned) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  if (!UUID_RE.test(id)) return NextResponse.json({ error: "Site not found" }, { status: 404 });
  const parsed = bodySchema.safeParse(await request.json().catch(() => ({})));
  if (!parsed.success) return NextResponse.json({ error: "Invalid rejection reason." }, { status: 400 });
  const reason = parsed.data.reason || null;
  try {
    const done = await getDb().transaction(async (tx) => {
      const rows = await tx.update(sites)
        .set({ status: "rejected", rejectionReason: reason ?? "Did not meet listing guidelines", updatedAt: new Date() })
        .where(eq(sites.id, id)).returning({ id: sites.id });
      if (!rows.length) return false;
      await tx.insert(adminLogs).values({ adminId: user.id, action: "site_rejected", targetTable: "sites", targetId: id, metadata: { reason } });
      return true;
    });
    if (!done) return NextResponse.json({ error: "Site not found" }, { status: 404 });
  } catch {
    return NextResponse.json({ error: "Could not reject this site." }, { status: 500 });
  }
  return NextResponse.json({ ok: true });
}
