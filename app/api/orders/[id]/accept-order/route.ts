import { NextResponse } from "next/server";
import { revalidatePath } from "next/cache";
import { orderErrorResponse, requireOrderUser } from "@/lib/api/order-guard";

/**
 * Seller accepts a newly-placed order (status "pending_seller_acceptance")
 * and work can begin. Distinct from /api/orders/[id]/accept, which is the
 * *buyer's* acceptance of a finished delivery — different party, different
 * stage of the same order. Seller identity is checked against the locked
 * order row in PG; a retry after success is refused, not re-applied.
 */
export async function POST(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const gate = await requireOrderUser();
  if ("response" in gate) return gate.response;

  try {
    const { sellerAcceptOrderPg } = await import("@/lib/db/orders");
    await sellerAcceptOrderPg({ orderId: id, sellerId: gate.user.id });
  } catch (err) {
    return orderErrorResponse(err, "Could not accept this order. Please try again.");
  }

  revalidatePath("/dashboard/orders");
  revalidatePath(`/dashboard/orders/${id}`);
  revalidatePath("/admin/orders");
  return NextResponse.json({ ok: true });
}
