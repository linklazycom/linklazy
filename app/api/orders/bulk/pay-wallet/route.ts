import { NextResponse } from "next/server";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { orderErrorResponse, requireOrderUser } from "@/lib/api/order-guard";

const schema = z.object({
  site_ids: z.array(z.string().uuid()).min(1).max(10),
  target_url: z.string().url(),
  anchor_text: z.string().trim().min(1).max(200),
  notes: z.string().trim().max(1000).optional(),
});

/**
 * Wallet-funded counterpart to /api/orders/bulk: charges the buyer's
 * wallet and places every order in one PG transaction, buyer and site
 * rows locked FOR UPDATE (lib/db/money/orders.ts), so concurrent
 * requests cannot overspend the balance. NOTE: there is no client
 * idempotency key or column for order placement, so a deliberate
 * second submit is a second (valid) order — same as the RPC before.
 */
export async function POST(request: Request) {
  const gate = await requireOrderUser({ emailVerified: true });
  if ("response" in gate) return gate.response;

  const body = await request.json().catch(() => null);
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.flatten().fieldErrors }, { status: 400 });
  }
  const { site_ids, target_url, anchor_text, notes } = parsed.data;

  try {
    const { placeBulkOrderWithWalletPg } = await import("@/lib/db/money/orders");
    const result = await placeBulkOrderWithWalletPg({
      buyerId: gate.user.id,
      siteIds: site_ids,
      targetUrl: target_url,
      anchorText: anchor_text,
      notes: notes ?? null,
    });
    if (!result.ok) {
      return NextResponse.json({ error: result.error ?? "Could not place order." }, { status: 402 });
    }
    if (result.created.length > 0) {
      revalidatePath("/dashboard/orders");
      revalidatePath("/admin/orders");
    }
    return NextResponse.json({ created: result.created, skipped: result.skipped, newBalance: result.newBalance });
  } catch (err) {
    return orderErrorResponse(err, "Could not place this order. Please try again.");
  }
}
