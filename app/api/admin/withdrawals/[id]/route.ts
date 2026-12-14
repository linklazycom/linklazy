import { NextResponse } from "next/server";
import { z } from "zod";
import { requireAdmin } from "@/lib/require-admin";
import { validatePaidProof } from "@/lib/payout-methods";
import { notifyWithdrawalStatus } from "@/lib/withdrawal-email";

const updateSchema = z.object({
  status: z.enum(["approved", "rejected", "paid"]),
  admin_note: z.string().trim().max(500).optional(),
  transaction_id: z.string().max(100).optional(),
  proof_url: z.string().max(600).optional(),
});

/**
 * Moves a withdrawal request forward (Batch D part 3: AdminBolt
 * PostgreSQL only, 503 with no DATABASE_URL). Rules:
 *  - only pending -> approved/rejected and approved -> paid/rejected
 *    are allowed ("paid" and "rejected" are final)
 *  - adminWithdrawalPg (lib/db/money/withdrawals.ts) re-checks the
 *    admin role inside the transaction, locks the request FOR UPDATE
 *    and applies that state machine there, so two clicks cannot run
 *    it twice and a rejected request can never be refunded again;
 *    assertActiveAdminPg first also refuses a banned/suspended admin
 *  - rejecting gives back the wallet_reserved part taken when the
 *    request was made (amount from the locked row, never the client),
 *    in the same transaction; the referral part frees itself. No
 *    debit happens here at all — the wallet was debited at request
 *    time — so "paid" cannot double-debit
 *  - marking "paid" needs the payout transaction ID (and may carry a
 *    proof link), validated before any write
 *  - the user gets an email on approved / paid / rejected (best
 *    effort, after the transaction commits; the response says whether
 *    it was sent). The original route wrote no admin_logs row.
 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const admin = await requireAdmin();
  if ("error" in admin) return NextResponse.json({ error: admin.error.message }, { status: admin.error.status });
  if (!process.env.DATABASE_URL) {
    return NextResponse.json({ error: "Withdrawals are temporarily unavailable." }, { status: 503 });
  }
  const { id } = await params;
  if (!z.string().uuid().safeParse(id).success) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }
  const parsed = updateSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.flatten().fieldErrors }, { status: 400 });
  }

  const target = parsed.data.status;
  let proof: { transaction_id: string; proof_url: string | null } | null = null;
  if (target === "paid") {
    const checked = validatePaidProof({
      transaction_id: parsed.data.transaction_id,
      proof_url: parsed.data.proof_url,
    });
    if (!checked.ok) return NextResponse.json({ error: checked.error }, { status: 400 });
    proof = { transaction_id: checked.transaction_id, proof_url: checked.proof_url };
  }

  const { assertActiveAdminPg, MoneyError } = await import("@/lib/db/admin-money");
  try {
    await assertActiveAdminPg(admin.adminId);
    const { adminWithdrawalPg } = await import("@/lib/db/money/withdrawals");
    const result = await adminWithdrawalPg({
      requestId: id,
      adminId: admin.adminId,
      target,
      adminNote: parsed.data.admin_note,
      proof,
    });
    const emailSent = await notifyWithdrawalStatus(null, result.email.userId, {
      status: target,
      amount: result.email.amount,
      method: result.email.method,
      bkash_number: result.email.bkash_number,
      account_number: result.email.account_number,
      account_name: result.email.account_name,
      bank_name: result.email.bank_name,
      transaction_id: proof?.transaction_id,
      proof_url: proof?.proof_url,
      admin_note: parsed.data.admin_note,
      siteUrl: process.env.NEXT_PUBLIC_SITE_URL ?? "https://linklazy.com",
    });
    return NextResponse.json({
      ok: true,
      ...(result.refunded !== undefined ? { refunded: result.refunded } : {}),
      ...(result.warning ? { warning: result.warning } : {}),
      emailSent,
    });
  } catch (err) {
    if (
      err instanceof MoneyError &&
      err.code !== "zero_delta" &&
      err.code !== "insufficient_balance_or_user_not_found"
    ) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    return NextResponse.json({ error: "Could not update this request. Please try again." }, { status: 500 });
  }
}
