import { NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { getGuardUser } from "@/lib/auth/guard";
import { getDb } from "@/lib/db/client";
import { siteLinkSlots, sites } from "@/lib/db/schema";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Slot must belong to the URL site, and that site to the caller. */
async function ownedSlot(siteId: string, slotId: string, userId: string) {
  if (!UUID_RE.test(siteId) || !UUID_RE.test(slotId)) return null;
  const [row] = await getDb().select({ id: siteLinkSlots.id }).from(siteLinkSlots)
    .innerJoin(sites, eq(sites.id, siteLinkSlots.siteId))
    .where(and(eq(siteLinkSlots.id, slotId), eq(siteLinkSlots.siteId, siteId), eq(sites.ownerId, userId)))
    .limit(1);
  return row ?? null;
}

export async function PATCH(request: Request, { params }: { params: Promise<{ id: string; slotId: string }> }) {
  const { id, slotId } = await params;
  const { user } = await getGuardUser();
  if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
  if (user.isBanned || user.isSuspended) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  const parsed = z.object({ is_active: z.boolean() }).safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Invalid slot state." }, { status: 400 });
  try {
    if (!(await ownedSlot(id, slotId, user.id))) return NextResponse.json({ error: "Not found" }, { status: 404 });
    await getDb().update(siteLinkSlots).set({ isActive: parsed.data.is_active }).where(eq(siteLinkSlots.id, slotId));
  } catch {
    return NextResponse.json({ error: "Could not update this slot." }, { status: 500 });
  }
  return NextResponse.json({ ok: true });
}

export async function DELETE(_request: Request, { params }: { params: Promise<{ id: string; slotId: string }> }) {
  const { id, slotId } = await params;
  const { user } = await getGuardUser();
  if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
  if (user.isBanned || user.isSuspended) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  try {
    if (!(await ownedSlot(id, slotId, user.id))) return NextResponse.json({ error: "Not found" }, { status: 404 });
    await getDb().delete(siteLinkSlots).where(eq(siteLinkSlots.id, slotId));
  } catch {
    return NextResponse.json({ error: "Could not delete this slot. It may have orders — deactivate it instead." }, { status: 500 });
  }
  return NextResponse.json({ ok: true });
}
