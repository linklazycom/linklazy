import { NextResponse } from "next/server";
import { revalidatePath } from "next/cache";
import { orderErrorResponse, requireOrderUser } from "@/lib/api/order-guard";

/**
 * Buyer accepts a delivery: delivered -> accepted + escrow release in
 * ONE PG transaction (lib/db/money/orders.ts). Ownership, status and
 * held escrow are checked against the locked order row, so a double
 * click or retry can never pay the seller twice, and a failed payout
 * rolls the status claim back with it.
 */
export async function POST(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const gate = await requireOrderUser();
  if ("response" in gate) return gate.response;

  try {
    const { acceptOrderPg } = await import("@/lib/db/money/orders");
    await acceptOrderPg({ orderId: id, buyerId: gate.user.id });
  } catch (err) {
    return orderErrorResponse(
      err,
      "Could not pay the seller right now. The order is still open — please try again."
    );
  }

  revalidatePath("/dashboard/orders");
  revalidatePath(`/dashboard/orders/${id}`);
  revalidatePath("/admin/orders");
  return NextResponse.json({ ok: true });
}
