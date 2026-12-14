import { NextResponse } from "next/server";
import { z } from "zod";
import { requireAdmin } from "@/lib/require-admin";

const schema = z.object({
  // Positive to credit the wallet, negative to debit it. Whole taka
  // only, never zero (there would be nothing to log), and bounded:
  // top-ups cap at ৳50,000, so ৳1,000,000 either way is already far
  // beyond a manual correction and keeps a typo from minting money.
  amount: z
    .number()
    .int()
    .min(-1_000_000)
    .max(1_000_000)
    .refine((n) => n !== 0, "Amount can't be zero."),
  notes: z.string().trim().max(280).optional(),
});

/**
 * Lets an admin manually adjust a user's spendable wallet balance
 * (PPV earnings/refunds/goodwill credit).
 *
 * Batch D part 3: AdminBolt PostgreSQL only, 503 with no DATABASE_URL.
 * adminAdjustWalletPg (lib/db/money/wallet.ts) re-checks the admin
 * role inside the transaction, locks the target profile FOR UPDATE,
 * refuses a debit that would take the balance below zero, and writes
 * the wallet_ledger and admin_logs rows in that same transaction — so
 * this cannot race the PPV-release cron or a withdrawal against the
 * same profile. assertActiveAdminPg first also refuses a banned or
 * suspended admin. The acting admin is the session user, never an id
 * from the body; there is deliberately no idempotency key in the
 * original contract, so a deliberate second identical adjustment is
 * a second adjustment (both are ledgered and logged).
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const check = await requireAdmin();
  if ("error" in check) return NextResponse.json({ error: check.error.message }, { status: check.error.status });
  if (!process.env.DATABASE_URL) {
    return NextResponse.json({ error: "Wallet adjustments are temporarily unavailable." }, { status: 503 });
  }
  const { id: targetId } = await params;
  if (!z.string().uuid().safeParse(targetId).success) {
    return NextResponse.json({ error: "User not found." }, { status: 404 });
  }
  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.flatten().fieldErrors }, { status: 400 });
  }
  const { amount, notes } = parsed.data;

  const { assertActiveAdminPg, MoneyError } = await import("@/lib/db/admin-money");
  try {
    await assertActiveAdminPg(check.adminId);
    const { adminAdjustWalletPg } = await import("@/lib/db/money/wallet");
    const newBalance = await adminAdjustWalletPg({ adminId: check.adminId, targetId, amount, notes });
    return NextResponse.json({ ok: true, balance: newBalance });
  } catch (err) {
    if (err instanceof MoneyError && err.code === "insufficient_balance_or_user_not_found") {
      if (amount < 0) {
        return NextResponse.json(
          { error: `Can't debit ৳${Math.abs(amount)} — user's wallet balance is lower than that (or the user wasn't found).` },
          { status: 400 }
        );
      }
      return NextResponse.json({ error: "User not found." }, { status: 404 });
    }
    if (err instanceof MoneyError && err.code !== "zero_delta") {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    return NextResponse.json({ error: "Could not adjust this wallet. Please try again." }, { status: 500 });
  }
}
