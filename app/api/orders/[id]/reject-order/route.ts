import { NextResponse } from "next/server";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { orderErrorResponse, requireOrderUser } from "@/lib/api/order-guard";

const rejectSchema = z.object({
  reason: z.string().trim().max(500).optional(),
});

/**
 * Seller declines a newly-placed order. A paid order's escrow is
 * refunded to the buyer's wallet in the same PG transaction as the
 * cancellation (lib/db/money/orders.ts), under the order row lock —
 * a retry sees the cancelled status and cannot refund twice.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const gate = await requireOrderUser();
  if ("response" in gate) return gate.response;

  const body = await request.json().catch(() => ({}));
  const parsed = rejectSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid request" }, { status: 400 });
  }

  try {
    const { rejectOrderPg } = await import("@/lib/db/money/orders");
    await rejectOrderPg({ orderId: id, sellerId: gate.user.id, reason: parsed.data.reason });
  } catch (err) {
    return orderErrorResponse(
      err,
      "Could not refund the buyer right now. The order is still open - please try again."
    );
  }

  revalidatePath("/dashboard/orders");
  revalidatePath(`/dashboard/orders/${id}`);
  revalidatePath("/admin/orders");
  return NextResponse.json({ ok: true });
}
