import { NextResponse } from "next/server";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { orderErrorResponse, requireOrderUser } from "@/lib/api/order-guard";

const bulkOrderSchema = z.object({
  site_ids: z.array(z.string().uuid()).min(1).max(10),
  target_url: z.string().url(),
  anchor_text: z.string().trim().min(1).max(200),
  notes: z.string().trim().max(1000).optional(),
});

/**
 * Bulk order is paid-only — exchange orders need a per-site
 * buyer_site_id pick. Each site becomes its own pending_payment order
 * in one PG transaction; prices come from the locked site rows and
 * skipped sites are reported with masked domains only.
 */
export async function POST(request: Request) {
  const gate = await requireOrderUser();
  if ("response" in gate) return gate.response;

  const body = await request.json().catch(() => null);
  const parsed = bulkOrderSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.flatten().fieldErrors }, { status: 400 });
  }
  const { site_ids, target_url, anchor_text, notes } = parsed.data;

  try {
    const { createBulkPendingOrdersPg } = await import("@/lib/db/orders");
    const result = await createBulkPendingOrdersPg({
      buyerId: gate.user.id,
      siteIds: site_ids,
      targetUrl: target_url,
      anchorText: anchor_text,
      notes,
    });
    if (result.created.length > 0) {
      revalidatePath("/dashboard/orders");
      revalidatePath("/admin/orders");
    }
    return NextResponse.json(result);
  } catch (err) {
    return orderErrorResponse(err, "Could not place these orders. Please try again.");
  }
}
