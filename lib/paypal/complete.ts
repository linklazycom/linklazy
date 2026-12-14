import { grantDepositBonus } from "@/lib/deposit-bonus-server";
import { claimOrderPaymentPg, finishWalletTopupPg } from "@/lib/db/money/topup";

/**
 * The two "payment is confirmed" steps, shared by the browser-return
 * callback (app/api/webhooks/paypal) and the backup webhook
 * (app/api/webhooks/paypal/events), on AdminBolt PostgreSQL (Batch C).
 * Both are idempotent under replay and concurrency: the payments row is
 * locked FOR UPDATE and only its initiated -> ... transition moves money,
 * in the same transaction (lib/db/money/topup.ts). The caller has already
 * verified the PayPal money (capture / webhook signature); payer and
 * amount are re-read from the payments row, never trusted from the caller.
 * The leading client argument is legacy, kept only so callers in other
 * batches keep compiling until they drop it — it is ignored.
 */
export interface PaymentToFinish {
  id: string;
  payer_id: string | null;
  credit_amount_bdt: number | null;
}

/**
 * Order payment: initiated -> held_escrow, then the order moves on. Safe
 * to call twice. Returns the claim outcome so a caller never reports
 * success for a row that failed / was refunded / belongs to another order.
 */
export async function finishOrderPayment(_legacyClient: unknown, pay: { id: string }, orderId: string) {
  return claimOrderPaymentPg(pay.id, orderId);
}

/**
 * Wallet top-up: initiated -> released (one-time gate) + wallet credit in
 * one transaction, then the deposit bonus.
 *  credited = this call credited the wallet; already = someone else already
 *  did; failed = nothing was committed, so the same callback (or the backup
 *  webhook) can retry without a second capture.
 */
export async function finishWalletTopup(
  _legacyClient: unknown,
  pay: PaymentToFinish,
  paypalOrderId: string
): Promise<"credited" | "already" | "failed"> {
  if (!pay.payer_id || !pay.credit_amount_bdt) return "failed";
  const outcome = await finishWalletTopupPg({
    paymentId: pay.id,
    provider: "paypal",
    providerTxnId: paypalOrderId,
    notes: "Wallet top-up via PayPal",
  });
  if (outcome === "credited") {
    // Best effort: a bonus problem must never undo or hide the top-up.
    await grantDepositBonus(null, {
      userId: pay.payer_id,
      paymentId: pay.id,
      amount: Number(pay.credit_amount_bdt),
      provider: "paypal",
    });
  }
  return outcome;
}
