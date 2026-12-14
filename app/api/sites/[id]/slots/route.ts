import { NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { getGuardUser } from "@/lib/auth/guard";
import { isValidPlacementPriceBdt, MIN_PLACEMENT_PRICE_USD } from "@/lib/pricing";
import { getDb } from "@/lib/db/client";
import { siteLinkSlots, siteSettings, sites } from "@/lib/db/schema";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const slotSchema = z.object({
  label: z.string().trim().min(1).max(200),
  link_type: z.enum(["dofollow", "nofollow"]),
  placement: z.enum(["in_content", "author_bio", "homepage", "sidebar"]),
  max_concurrent_orders: z.coerce.number().int().min(1).max(100).default(1),
  price_amount: z.coerce.number().int().min(0).optional(),
  accepts_exchange: z.boolean().default(true),
  accepts_paid: z.boolean().default(true),
  content_provided_by: z.enum(["seller", "buyer"]).default("seller"),
});

/** PG twin of lib/exchange-rate (that module still takes a Supabase client). */
async function bdtPerUsdPg(): Promise<number> {
  const [row] = await getDb().select({ value: siteSettings.value }).from(siteSettings)
    .where(eq(siteSettings.key, "bdt_per_usd")).limit(1);
  const rate = Number(row?.value ?? 125);
  return Number.isFinite(rate) && rate > 0 ? rate : 125;
}

/** Batch C: PG, site owner only. A stated paid slot price must meet the $25 floor. */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id: siteId } = await params;
  const { user } = await getGuardUser();
  if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
  if (user.isBanned || user.isSuspended) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  if (!UUID_RE.test(siteId)) return NextResponse.json({ error: "Not found" }, { status: 404 });
  const parsed = slotSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: parsed.error.flatten().fieldErrors }, { status: 400 });
  const d = parsed.data;
  const db = getDb();
  try {
    const [site] = await db.select({ id: sites.id }).from(sites)
      .where(and(eq(sites.id, siteId), eq(sites.ownerId, user.id))).limit(1);
    if (!site) return NextResponse.json({ error: "Not found" }, { status: 404 });
    if (d.accepts_paid && d.price_amount !== undefined && !isValidPlacementPriceBdt(d.price_amount, await bdtPerUsdPg())) {
      return NextResponse.json({ error: `Paid placements must be priced at least $${MIN_PLACEMENT_PRICE_USD}.` }, { status: 400 });
    }
    await db.insert(siteLinkSlots).values({
      siteId, label: d.label, linkType: d.link_type, placement: d.placement,
      maxConcurrentOrders: d.max_concurrent_orders, priceAmount: d.price_amount ?? null,
      acceptsExchange: d.accepts_exchange, acceptsPaid: d.accepts_paid,
      contentProvidedBy: d.content_provided_by,
    });
  } catch {
    return NextResponse.json({ error: "Could not create this slot." }, { status: 500 });
  }
  return NextResponse.json({ ok: true });
}
