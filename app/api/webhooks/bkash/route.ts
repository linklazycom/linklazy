import { NextResponse } from "next/server";
import { executeBkashPayment } from "@/lib/bkash/client";
import { grantDepositBonus } from "@/lib/deposit-bonus-server";
import {
  claimOrderPaymentPg,
  finishWalletTopupPg,
  loadPaymentPg,
  markPaymentExecutedPg,
  markPaymentFailedPg,
} from "@/lib/db/money/topup";

/**
 * bKash browser callback on AdminBolt PG (Batch C).
 *
 * There is no bKash signature on this redirect, so trust comes from
 * executing the payment against bKash itself (Completed + BDT + amount
 * covered) and from the payments row we wrote at initiation — user_id /
 * amount in the URL are client-controlled and never read. Replay and
 * concurrency: the payments row is locked FOR UPDATE and only its
 * initiated -> released / held_escrow transition moves money, in the same
 * transaction as the wallet credit (lib/db/money/topup.ts). There is no
 * payment_webhook_events table in this schema.
 */

type PaymentRow = NonNullable<Awaited<ReturnType<typeof loadPaymentPg>>>;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function GET(request: Request) {
  const url = new URL(request.url);
  const paymentID = url.searchParams.get("paymentID");
  const status = url.searchParams.get("status"); // success | failure | cancel
  const kind = url.searchParams.get("kind"); // "wallet_topup" | null (= order)
  const siteUrl = process.env.NEXT_PUBLIC_SITE_URL ?? "http://localhost:3000";

  // NOTE: subscription plans were removed — there is no "kind=subscription" branch.
  if (kind === "wallet_topup") {
    return handleWalletTopupCallback(paymentID, status, siteUrl);
  }
  return handleOrderCallback(paymentID, url.searchParams.get("order_id"), status, siteUrl);
}

/**
 * Asks bKash to execute the payment and verifies it really completed for at
 * least the expected BDT amount. If an earlier callback already executed and
 * verified it (but a later step failed), that result is reused instead of
 * calling bKash again (bKash rejects a second execute).
 */
async function executeAndVerify(pay: PaymentRow, paymentID: string, expectedBdt: number) {
  if ((pay.raw_response as { executed?: boolean } | null)?.executed === true) return;

  const result = await executeBkashPayment(paymentID);
  if (result.paymentID && result.paymentID !== paymentID) throw new Error("Payment mismatch");
  if (result.currency && result.currency !== "BDT") throw new Error("Unexpected currency");
  if (Number(result.amount) + 0.001 < expectedBdt) throw new Error("Paid amount is lower than expected");

  // Keep only the reconciliation fields, not the whole provider body.
  await markPaymentExecutedPg(pay.id, {
    executed: true,
    trxID: result.trxID ?? null,
    transactionStatus: result.transactionStatus,
    amount: result.amount,
    currency: result.currency,
  });
}

async function handleOrderCallback(
  paymentID: string | null,
  orderId: string | null,
  status: string | null,
  siteUrl: string
) {
  if (!paymentID || !orderId || !UUID_RE.test(orderId)) {
    return NextResponse.redirect(`${siteUrl}/dashboard/orders?payment=error`);
  }

  // For order payments the payment row must belong to THIS order.
  const pay = await loadPaymentPg("bkash", paymentID, orderId);
  if (!pay) {
    return NextResponse.redirect(`${siteUrl}/dashboard/orders?payment=error`);
  }

  // Already processed (refresh / retry): re-advance only if this row is
  // really held/released (checked under the row lock), then stop.
  if (pay.status === "held_escrow" || pay.status === "released") {
    await claimOrderPaymentPg(pay.id, orderId);
    return NextResponse.redirect(`${siteUrl}/dashboard/orders/${orderId}?payment=success`);
  }

  if (status !== "success") {
    await markPaymentFailedPg(pay.id);
    return NextResponse.redirect(`${siteUrl}/dashboard/orders/${orderId}?payment=cancelled`);
  }

  if (pay.status !== "initiated") {
    return NextResponse.redirect(`${siteUrl}/dashboard/orders/${orderId}?payment=error`);
  }

  try {
    await executeAndVerify(pay, paymentID, Number(pay.amount));
    const outcome = await claimOrderPaymentPg(pay.id, orderId);
    if (outcome === "failed") {
      return NextResponse.redirect(`${siteUrl}/dashboard/orders/${orderId}?payment=error`);
    }
    return NextResponse.redirect(`${siteUrl}/dashboard/orders/${orderId}?payment=success`);
  } catch {
    // Left as "initiated" on purpose: an uncertain error must not mark a
    // possibly-paid payment as failed. An admin can reconcile it.
    return NextResponse.redirect(`${siteUrl}/dashboard/orders/${orderId}?payment=error`);
  }
}

async function handleWalletTopupCallback(
  paymentID: string | null,
  status: string | null,
  siteUrl: string
) {
  if (!paymentID) {
    return NextResponse.redirect(`${siteUrl}/dashboard/billing?wallet=error`);
  }

  const pay = await loadPaymentPg("bkash", paymentID, null);
  if (!pay || !pay.payer_id || !pay.credit_amount_bdt || pay.order_id) {
    return NextResponse.redirect(`${siteUrl}/dashboard/billing?wallet=error`);
  }

  if (pay.status === "released") {
    return NextResponse.redirect(`${siteUrl}/dashboard/billing?wallet=success`);
  }

  if (status !== "success") {
    await markPaymentFailedPg(pay.id);
    return NextResponse.redirect(`${siteUrl}/dashboard/billing?wallet=cancelled`);
  }

  if (pay.status !== "initiated") {
    return NextResponse.redirect(`${siteUrl}/dashboard/billing?wallet=error`);
  }

  const amount = Number(pay.credit_amount_bdt);

  try {
    await executeAndVerify(pay, paymentID, amount);

    // Claim (initiated -> released) + wallet credit + ledger in ONE PG
    // transaction; a duplicate or replayed callback credits nothing, and a
    // failed credit leaves the payment initiated so a retry can succeed.
    const outcome = await finishWalletTopupPg({
      paymentId: pay.id,
      provider: "bkash",
      providerTxnId: paymentID,
      notes: "Wallet top-up via bKash",
    });
    if (outcome === "failed") {
      return NextResponse.redirect(`${siteUrl}/dashboard/billing?wallet=error`);
    }
    if (outcome === "credited") {
      // Best effort: a bonus problem must never undo or hide the top-up.
      await grantDepositBonus(null, { userId: pay.payer_id, paymentId: pay.id, amount, provider: "bkash" });
    }
    return NextResponse.redirect(`${siteUrl}/dashboard/billing?wallet=success`);
  } catch {
    return NextResponse.redirect(`${siteUrl}/dashboard/billing?wallet=error`);
  }
}
