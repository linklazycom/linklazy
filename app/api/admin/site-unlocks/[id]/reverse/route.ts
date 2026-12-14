import { NextResponse } from "next/server";
import { z } from "zod";
import { requireAdmin } from "@/lib/require-admin";

/**
 * Reverses a pay-per-view unlock while its earning is still "pending"
 * (i.e. within the hold window): refunds the buyer's spend back to
 * their wallet, cancels the seller's pending earning, and revokes the
 * buyer's access to the listing.
 *
 * Batch D part 3: AdminBolt PostgreSQL only. reverseSiteUnlockPg
 * (lib/db/money/unlock.ts) re-checks the admin role inside the
 * transaction and locks the unlock row FOR UPDATE, so a double click
 * or two admins at once serialise: the first reverses and refunds,
 * the second sees a non-pending row and is refused before any wallet
 * write — an already-reversed (or released) unlock is never refunded
 * twice. The refund amount comes from the locked row, never the
 * client. assertActiveAdminPg first also refuses a banned/suspended
 * admin. The original route wrote no admin_logs row, so none is added.
 * With no DATABASE_URL this answers 503.
 */
export async function POST(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const admin = await requireAdmin();
  if ("error" in admin) return NextResponse.json({ error: admin.error.message }, { status: admin.error.status });
  if (!process.env.DATABASE_URL) {
    return NextResponse.json({ error: "Unlock reversal is temporarily unavailable." }, { status: 503 });
  }
  const { id: unlockId } = await params;
  if (!z.string().uuid().safeParse(unlockId).success) {
    return NextResponse.json({ error: "Unlock not found" }, { status: 404 });
  }

  const { assertActiveAdminPg, MoneyError } = await import("@/lib/db/admin-money");
  try {
    await assertActiveAdminPg(admin.adminId);
    const { reverseSiteUnlockPg } = await import("@/lib/db/money/unlock");
    await reverseSiteUnlockPg({ unlockId, adminId: admin.adminId });
  } catch (err) {
    if (
      err instanceof MoneyError &&
      err.code !== "zero_delta" &&
      err.code !== "insufficient_balance_or_user_not_found"
    ) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    return NextResponse.json({ error: "Could not reverse this unlock. Please try again." }, { status: 500 });
  }
  return NextResponse.json({ ok: true });
}
