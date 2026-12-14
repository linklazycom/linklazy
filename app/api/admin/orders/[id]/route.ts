import { NextResponse } from "next/server";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { requireAdmin } from "@/lib/require-admin";
import { orderErrorResponse } from "@/lib/api/order-guard";

// Admin override for an order's lifecycle — separate from the buyer/seller
// dispute flow (which has its own resolve endpoint and its own record of
// *why*). This is for cases with no formal dispute: a stuck order, a
// seller who's gone unresponsive, a mistaken order, etc.
//
// Batch D part 3: AdminBolt PostgreSQL only. adminOrderActionPg
// (lib/db/money/orders.ts) re-checks the admin role inside the
// transaction, locks the order row FOR UPDATE, refuses a terminal
// order (accepted/cancelled/refunded, so escrow can never move twice),
// moves the escrow and writes the admin_logs row in that same
// transaction. assertActiveAdminPg first also refuses a banned or
// suspended admin, which the role-only in-transaction check does not.
// With no DATABASE_URL this answers 503 rather than writing anywhere else.
//
// Money rules: force_accept pays the seller (price minus commission)
// from escrow; cancel/refund return wallet payments to the buyer's
// wallet, while bKash/PayPal payments are marked refunded and must be
// returned via the provider (the warning in the response).
const actionSchema = z.object({
  action: z.enum(["cancel", "refund", "force_accept", "extend_deadline"]),
  note: z.string().trim().max(1000).optional(),
  extend_hours: z.number().int().min(1).max(720).optional(),
});

export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const admin = await requireAdmin();
  if ("error" in admin) return NextResponse.json({ error: admin.error.message }, { status: admin.error.status });
  if (!process.env.DATABASE_URL) {
    return NextResponse.json({ error: "Order actions are temporarily unavailable." }, { status: 503 });
  }
  const { id } = await params;
  if (!z.string().uuid().safeParse(id).success) {
    return NextResponse.json({ error: "Order not found" }, { status: 404 });
  }
  const parsed = actionSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.flatten().fieldErrors }, { status: 400 });
  }

  try {
    const { assertActiveAdminPg } = await import("@/lib/db/admin-money");
    await assertActiveAdminPg(admin.adminId);
    const { adminOrderActionPg } = await import("@/lib/db/money/orders");
    const { manualProviderRefund } = await adminOrderActionPg({
      orderId: id,
      adminId: admin.adminId,
      action: parsed.data.action,
      note: parsed.data.note,
      extendHours: parsed.data.extend_hours,
    });
    revalidatePath("/dashboard/orders");
    revalidatePath("/admin/orders");
    revalidatePath(`/admin/orders/${id}`);
    return NextResponse.json({
      ok: true,
      ...(manualProviderRefund
        ? { warning: "This payment was made via bKash/PayPal: return the money through the provider manually." }
        : {}),
    });
  } catch (err) {
    // Client-written MoneyError messages pass through; raw DB errors do not.
    return orderErrorResponse(err, "Money step failed, order not changed.");
  }
}
