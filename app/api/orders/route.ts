import { NextResponse } from "next/server";
import { revalidatePath } from "next/cache";
import { createOrderSchema } from "@/lib/validators/order";
import { orderErrorResponse, requireOrderUser } from "@/lib/api/order-guard";

/**
 * Create a single order on PG (Batch C). Buyer = session user; seller,
 * price and coupon discount are recomputed from locked DB rows in
 * lib/db/orders.ts — the client can never send a price. Paid orders
 * start pending_payment (bKash/PayPal next; wallet checkout is
 * /api/orders/pay-wallet and takes no coupon, as before).
 */
export async function POST(request: Request) {
  const gate = await requireOrderUser();
  if ("response" in gate) return gate.response;

  const body = await request.json().catch(() => null);
  const parsed = createOrderSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.flatten().fieldErrors }, { status: 400 });
  }
  const input = parsed.data;

  try {
    const { createOrderPg } = await import("@/lib/db/orders");
    const order = await createOrderPg({
      buyerId: gate.user.id,
      siteId: input.site_id,
      slotId: input.slot_id,
      buyerSiteId: input.buyer_site_id,
      orderType: input.order_type,
      targetUrl: input.target_url,
      anchorText: input.anchor_text,
      notes: input.notes,
      couponCode: input.coupon_code,
    });
    revalidatePath("/dashboard/orders");
    revalidatePath("/admin/orders");
    return NextResponse.json({ id: order.id });
  } catch (err) {
    return orderErrorResponse(err, "Could not place this order. Please try again.");
  }
}
