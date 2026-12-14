import { NextResponse } from "next/server";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { orderErrorResponse, requireOrderUser } from "@/lib/api/order-guard";

const schema = z.object({
  site_id: z.string().uuid(),
  target_url: z.string().url(),
  anchor_text: z.string().trim().min(1).max(200),
  notes: z.string().trim().max(1000).optional(),
});

/**
 * Single-site counterpart to /api/orders/bulk/pay-wallet — the same
 * atomic PG wallet placement with one site. Charged and created in
 * one transaction; no pending_payment redirect. No idempotency key
 * exists for placement (see bulk/pay-wallet), so a second submit is
 * a second order, as with the RPC before.
 */
export async function POST(request: Request) {
  const gate = await requireOrderUser({ emailVerified: true });
  if ("response" in gate) return gate.response;

  const body = await request.json().catch(() => null);
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.flatten().fieldErrors }, { status: 400 });
  }
  const { site_id, target_url, anchor_text, notes } = parsed.data;

  try {
    const { placeBulkOrderWithWalletPg } = await import("@/lib/db/money/orders");
    const result = await placeBulkOrderWithWalletPg({
      buyerId: gate.user.id,
      siteIds: [site_id],
      targetUrl: target_url,
      anchorText: anchor_text,
      notes: notes ?? null,
    });
    if (!result.ok || result.createdOrderIds.length === 0) {
      return NextResponse.json(
        { error: result.error ?? result.skipped[0]?.reason ?? "Could not place this order." },
        { status: 402 }
      );
    }
    // Without this, Next's Router Cache can keep serving the pre-order
    // /dashboard/orders snapshot after a soft navigation.
    revalidatePath("/dashboard/orders");
    revalidatePath("/admin/orders");
    return NextResponse.json({ id: result.createdOrderIds[0], newBalance: result.newBalance });
  } catch (err) {
    return orderErrorResponse(err, "Could not place this order. Please try again.");
  }
}
