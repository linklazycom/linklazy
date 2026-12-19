import { grantDepositBonus } from "@/lib/deposit-bonus-server";
import { finishWalletTopupPg } from "@/lib/db/money/topup";

/**
 * Stripe "payment confirmed" step, mirroring lib/paypal/complete.ts:
 * initiated -> released + wallet credit in one row-locked transaction,
 * then the deposit bonus. Idempotent under webhook replay/concurrency;
 * payer and amount are re-read from the payments row.
 */
export async function finishStripeWalletTopup(
  pay: { id: string; payer_id: string | null; credit_amount_bdt: number | null },
  sessionId: string
): Promise<"credited" | "already" | "failed"> {
  if (!pay.payer_id || !pay.credit_amount_bdt) return "failed";
  const outcome = await finishWalletTopupPg({
    paymentId: pay.id,
    provider: "stripe",
    providerTxnId: sessionId,
    notes: "Wallet top-up via Stripe",
  });
  if (outcome === "credited") {
    await grantDepositBonus(null, {
      userId: pay.payer_id,
      paymentId: pay.id,
      amount: Number(pay.credit_amount_bdt),
      provider: "stripe",
    });
  }
  return outcome;
}
