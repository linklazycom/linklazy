import { NextResponse } from "next/server";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { orderErrorResponse, requireOrderUser } from "@/lib/api/order-guard";

const resolveSchema = z.object({
  resolution: z.enum(["resolved_buyer", "resolved_seller"]),
  notes: z.string().trim().max(2000).optional(),
});

/**
 * Admin dispute resolution in one PG transaction: dispute claim,
 * order status, escrow refund/release and the admin log either all
 * land or none do (lib/db/money/orders.ts, which also re-checks the
 * admin role against PG profiles). An already-resolved dispute or a
 * closed order is a 409, so a retry can never move money twice.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id: disputeId } = await params;
  const gate = await requireOrderUser({ admin: true });
  if ("response" in gate) return gate.response;

  const body = await request.json().catch(() => null);
  const parsed = resolveSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.flatten().fieldErrors }, { status: 400 });
  }

  try {
    const { resolveDisputePg } = await import("@/lib/db/money/orders");
    const { orderId, manualProviderRefund } = await resolveDisputePg({
      disputeId,
      adminId: gate.user.id,
      resolution: parsed.data.resolution,
      notes: parsed.data.notes,
    });
    revalidatePath("/admin/disputes");
    revalidatePath(`/admin/disputes/${disputeId}`);
    revalidatePath("/dashboard/orders");
    revalidatePath(`/dashboard/orders/${orderId}`);
    revalidatePath("/admin/orders");
    revalidatePath("/admin/revenue");
    return NextResponse.json({
      ok: true,
      ...(manualProviderRefund
        ? { warning: "This payment was made via bKash/PayPal: return the money through the provider manually." }
        : {}),
    });
  } catch (err) {
    return orderErrorResponse(err, "Resolution failed, dispute left open. Please try again.");
  }
}
