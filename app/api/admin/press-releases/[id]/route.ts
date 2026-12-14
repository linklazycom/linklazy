import { NextResponse } from "next/server";
import { z } from "zod";
import { requireAdmin } from "@/lib/require-admin";
import { PRESS_STATUSES, type PressStatus } from "@/lib/press-release-flow";
import { notifyPressStatus } from "@/lib/press-release-notify";

const schema = z.object({
  status: z.enum(PRESS_STATUSES as [PressStatus, ...PressStatus[]]),
  admin_note: z.string().trim().max(2000).nullable().optional(),
  delivery_url: z.string().max(700).nullable().optional(),
  expected_delivery_date: z.string().max(10).nullable().optional(), // YYYY-MM-DD or empty
  supplier_name: z.string().trim().max(120).nullable().optional(),
  supplier_cost: z.union([z.number(), z.string()]).nullable().optional(),
  internal_note: z.string().trim().max(2000).nullable().optional(),
});

/**
 * Updates a press-release order (Batch 19B rules, Batch E4b on PG):
 *  - status moves follow PRESS_TRANSITIONS ("published"/"cancelled" are final)
 *  - "published" needs an https delivery link
 *  - supplier / cost / internal note go to the admin-only fulfillment table
 * The admin is re-checked in PG and the order row is locked FOR UPDATE in
 * lib/press-release-db.ts, so the order and fulfillment commit together
 * and two admins cannot both move the same order. The client is emailed
 * after the commit when the status changes (best effort; emailSent says).
 */
export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const admin = await requireAdmin();
  if ("error" in admin) return NextResponse.json({ error: admin.error.message }, { status: admin.error.status });
  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Invalid update" }, { status: 400 });
  const input = parsed.data;
  const { id } = await params;

  let result;
  try {
    const { updatePressOrderPg, PressError } = await import("@/lib/press-release-db");
    try {
      result = await updatePressOrderPg(admin.adminId, id, input);
    } catch (err) {
      if (err instanceof PressError) return NextResponse.json({ error: err.message }, { status: err.status });
      throw err;
    }
  } catch {
    return NextResponse.json({ error: "Could not save the order. Please try again." }, { status: 500 });
  }

  let emailSent: boolean | null = null;
  if (result.changed) {
    emailSent = await notifyPressStatus(result.userId, {
      status: input.status,
      headline: result.headline,
      note: input.admin_note,
      deliveryUrl: result.deliveryUrl,
      expectedAt: result.expectedAt,
    });
  }
  return NextResponse.json({ ok: true, emailSent });
}
