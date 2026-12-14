import { NextResponse } from "next/server";
import { orderErrorResponse, requireOrderUser } from "@/lib/api/order-guard";
import { z } from "zod";

const reviewSchema = z.object({
  rating: z.number().int().min(1).max(5),
  comment: z.string().trim().max(1000).optional(),
});

/** Review a completed order; party/status/duplicate checked under the row lock. */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id: orderId } = await params;
  const gate = await requireOrderUser();
  if ("response" in gate) return gate.response;

  const body = await request.json().catch(() => null);
  const parsed = reviewSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.flatten().fieldErrors }, { status: 400 });
  }

  try {
    const { reviewOrderPg } = await import("@/lib/db/orders");
    await reviewOrderPg({
      orderId,
      userId: gate.user.id,
      rating: parsed.data.rating,
      comment: parsed.data.comment,
    });
  } catch (err) {
    return orderErrorResponse(err, "Could not save this review. Please try again.");
  }
  return NextResponse.json({ ok: true });
}
