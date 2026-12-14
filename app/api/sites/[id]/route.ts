import { NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { getGuardUser } from "@/lib/auth/guard";
import { getDb } from "@/lib/db/client";
import { sites } from "@/lib/db/schema";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const payPerViewSchema = z.object({
  pay_per_view_enabled: z.boolean(),
  view_price: z.coerce.number().int().min(50).max(500).nullable().optional(),
  access_duration_days: z.coerce.number().int().min(1).nullable().optional(),
});

/** Batch C: PG, owner only (ownership also in the update WHERE). */
export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id: siteId } = await params;
  const { user } = await getGuardUser();
  if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
  if (user.isBanned || user.isSuspended) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  if (!UUID_RE.test(siteId)) return NextResponse.json({ error: "Site not found or not owned by you." }, { status: 404 });
  const parsed = payPerViewSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: parsed.error.flatten().fieldErrors }, { status: 400 });
  const { pay_per_view_enabled, view_price, access_duration_days } = parsed.data;
  if (pay_per_view_enabled && !view_price) {
    return NextResponse.json({ error: "Set a view price (৳50-500) to enable pay-per-view." }, { status: 400 });
  }
  try {
    const rows = await getDb().update(sites).set({
      payPerViewEnabled: pay_per_view_enabled,
      viewPrice: pay_per_view_enabled ? view_price : null,
      accessDurationDays: access_duration_days ?? null, updatedAt: new Date(),
    }).where(and(eq(sites.id, siteId), eq(sites.ownerId, user.id))).returning({ id: sites.id });
    if (!rows.length) return NextResponse.json({ error: "Site not found or not owned by you." }, { status: 404 });
  } catch {
    return NextResponse.json({ error: "Could not update pay-per-view settings." }, { status: 500 });
  }
  return NextResponse.json({ ok: true });
}
