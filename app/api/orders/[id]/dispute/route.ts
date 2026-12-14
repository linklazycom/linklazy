import { NextResponse } from "next/server";
import { orderErrorResponse, requireOrderUser } from "@/lib/api/order-guard";
import { z } from "zod";

const disputeSchema = z.object({
  reason: z.string().trim().min(10).max(2000),
});

/**
 * Either party opens a dispute. Participation, closed-order and
 * already-open checks run under the order row lock in PG, so retries
 * cannot open a second dispute.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id: orderId } = await params;
  const gate = await requireOrderUser();
  if ("response" in gate) return gate.response;

  const body = await request.json().catch(() => null);
  const parsed = disputeSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.flatten().fieldErrors }, { status: 400 });
  }

  try {
    const { openDisputePg } = await import("@/lib/db/orders");
    await openDisputePg({ orderId, userId: gate.user.id, reason: parsed.data.reason });
  } catch (err) {
    return orderErrorResponse(err, "Could not open this dispute. Please try again.");
  }
  return NextResponse.json({ ok: true });
}
