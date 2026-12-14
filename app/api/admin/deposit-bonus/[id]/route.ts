import { NextResponse } from "next/server";
import { z } from "zod";
import { requireAdmin } from "@/lib/require-admin";
import { isUuid } from "@/lib/opportunities/rules";

const schema = z.object({ action: z.enum(["clawback", "retry"]) });

/**
 * clawback: use AFTER refunding the deposit at the payment provider. Takes back only the unspent part of the bonus.
 * retry: gives a bonus whose wallet credit failed another try.
 *
 * Batch D: PostgreSQL. The admin is re-checked in PG (banned/suspended
 * refused) before the money move; the move itself is Batch C's own
 * row-locked transaction, so the admin log follows in a second one.
 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const admin = await requireAdmin();
  if ("error" in admin) return NextResponse.json({ error: admin.error.message }, { status: admin.error.status });
  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Invalid request." }, { status: 400 });
  const { id } = await params;
  if (!isUuid(id)) return NextResponse.json({ error: "Invalid id." }, { status: 400 });

  const db = await import("@/lib/db/admin-content");
  try {
    await db.assertAdminPg(admin.adminId);
  } catch (err) {
    if (err instanceof db.ContentError) return NextResponse.json({ error: err.message }, { status: err.status });
    return NextResponse.json({ error: "Could not check your account." }, { status: 500 });
  }

  const { clawBackBonus, retryFailedBonus } = await import("@/lib/deposit-bonus-server");
  // Leading argument is the ignored legacy client kept by Batch C.
  const result = parsed.data.action === "clawback" ? await clawBackBonus(null, id) : await retryFailedBonus(null, id);
  if (!result.ok) return NextResponse.json({ error: result.error ?? "Failed" }, { status: 409 });

  // Money has moved; a log failure must not invite a retry of it.
  try {
    await db.logDepositBonusActionPg(admin.adminId, `deposit_bonus_${parsed.data.action}`, id, result);
  } catch { /* wallet ledger still records the move */ }
  return NextResponse.json(result);
}
