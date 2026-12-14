import { NextResponse } from "next/server";
import { capturePaypalOrder, paypalCapturedUsd } from "@/lib/paypal/client";
import { finishOrderPayment, finishWalletTopup } from "@/lib/paypal/complete";
import { loadPaymentPg, markPaymentExecutedPg } from "@/lib/db/money/topup";

/**
 * PayPal browser-return callback on AdminBolt PG (Batch C).
 *
 * There is no PayPal signature on this redirect, so trust comes from
 * capturing the order against PayPal itself (COMPLETED + USD amount
 * covered) and from the payments row we wrote at initiation — user_id /
 * amount in the URL are client-controlled and never read. Replay and
 * concurrency: the payments row is locked FOR UPDATE and only its
 * initiated -> held_escrow / released transition moves money, in the same
 * transaction as the order advance / wallet credit (lib/paypal/complete.ts,
 * lib/db/money/topup.ts), so a refresh or this callback racing the backup
 * webhook moves nothing twice. There is no payment_webhook_events table in
 * this schema. Failures only ever redirect to a generic error page — no
 * provider or database error text reaches the browser.
 */

type PaymentRow = NonNullable<Awaited<ReturnType<typeof loadPaymentPg>>>;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function GET(request: Request) {
  const url = new URL(request.url);
  const paypalOrderId = url.searchParams.get("token"); // PayPal appends this to the return_url
  const kind = url.searchParams.get("kind"); // "wallet_topup" | null (= order)
  const siteUrl = process.env.NEXT_PUBLIC_SITE_URL ?? "http://localhost:3000";

  try {
    if (kind === "wallet_topup") {
      return await handleWalletTopupCallback(paypalOrderId, siteUrl);
    }
    return await handleOrderCallback(paypalOrderId, url.searchParams.get("order_id"), siteUrl);
  } catch {
    // e.g. the database is unreachable: a possibly-paid payment stays
    // "initiated" for the backup webhook / an admin, and nothing raw leaks.
    return NextResponse.redirect(
      kind === "wallet_topup"
        ? `${siteUrl}/dashboard/billing?wallet=error`
        : `${siteUrl}/dashboard/orders?payment=error`
    );
  }
}

/**
 * Captures the PayPal order and verifies it completed for at least the
 * expected USD amount. If an earlier callback (or the backup webhook)
 * already captured and verified it but a later step failed, the capture
 * is not repeated.
 */
async function captureAndVerify(pay: PaymentRow, paypalOrderId: string) {
  if ((pay.raw_response as { captured?: boolean } | null)?.captured === true) return;

  // payments.amount is an integer column, so a non-integer USD amount is
  // rounded there (10.60 -> 11 would reject its own capture); initiation
  // records the exact USD asked for in raw_response.expected_usd. Older
  // rows fall back to the stored amount, exactly as the backup webhook.
  const expectedUsd = Number(
    (pay.raw_response as { expected_usd?: unknown } | null)?.expected_usd ?? pay.amount
  );
  if (!Number.isFinite(expectedUsd) || expectedUsd <= 0) throw new Error("Invalid expected amount");

  const captured = await capturePaypalOrder(paypalOrderId);
  if (captured.status !== "COMPLETED") throw new Error("Payment was not completed");
  if (paypalCapturedUsd(captured) + 0.009 < expectedUsd) {
    throw new Error("Paid amount is lower than expected");
  }

  // Keep rate_bdt_per_usd / expected_usd for reconciliation; store no
  // provider body beyond the verified status.
  await markPaymentExecutedPg(pay.id, {
    ...(pay.raw_response ?? {}),
    captured: true,
    status: captured.status,
  });
}

async function handleOrderCallback(
  paypalOrderId: string | null,
  orderId: string | null,
  siteUrl: string
) {
  if (!orderId || !UUID_RE.test(orderId) || !paypalOrderId) {
    return NextResponse.redirect(`${siteUrl}/dashboard/orders?payment=error`);
  }

  // SECURITY: the PayPal order must be the one we created for THIS order
  // (loadPaymentPg also refuses an ambiguous provider_txn_id match).
  const pay = await loadPaymentPg("paypal", paypalOrderId, orderId);
  if (!pay) {
    return NextResponse.redirect(`${siteUrl}/dashboard/orders?payment=error`);
  }

  // Already processed (refresh / retry): re-advance only if this row is
  // really held/released (checked under the row lock), then stop.
  if (pay.status === "held_escrow" || pay.status === "released") {
    const outcome = await finishOrderPayment(null, pay, orderId);
    return NextResponse.redirect(
      `${siteUrl}/dashboard/orders/${orderId}?payment=${outcome === "failed" ? "error" : "success"}`
    );
  }

  if (pay.status !== "initiated") {
    return NextResponse.redirect(`${siteUrl}/dashboard/orders/${orderId}?payment=error`);
  }

  try {
    await captureAndVerify(pay, paypalOrderId);

    // One-time gate: only the first caller flips initiated -> held_escrow,
    // under the payments row lock, in the same transaction as the advance.
    const outcome = await finishOrderPayment(null, pay, orderId);
    return NextResponse.redirect(
      `${siteUrl}/dashboard/orders/${orderId}?payment=${outcome === "failed" ? "error" : "success"}`
    );
  } catch {
    // Left as "initiated" on purpose: an uncertain error must not mark a
    // possibly-paid payment as failed. An admin can reconcile it.
    return NextResponse.redirect(`${siteUrl}/dashboard/orders/${orderId}?payment=error`);
  }
}

async function handleWalletTopupCallback(paypalOrderId: string | null, siteUrl: string) {
  if (!paypalOrderId) {
    return NextResponse.redirect(`${siteUrl}/dashboard/billing?wallet=error`);
  }

  // SECURITY: never trust user_id/amount from the query string — use the
  // payments row we wrote at initiation time, and it must be a top-up row,
  // not an order payment.
  const pay = await loadPaymentPg("paypal", paypalOrderId, null);
  if (!pay || !pay.payer_id || !pay.credit_amount_bdt || pay.order_id) {
    return NextResponse.redirect(`${siteUrl}/dashboard/billing?wallet=error`);
  }

  if (pay.status === "released") {
    return NextResponse.redirect(`${siteUrl}/dashboard/billing?wallet=success`);
  }
  if (pay.status !== "initiated") {
    return NextResponse.redirect(`${siteUrl}/dashboard/billing?wallet=error`);
  }

  try {
    await captureAndVerify(pay, paypalOrderId);
    const result = await finishWalletTopup(null, pay, paypalOrderId);
    return NextResponse.redirect(`${siteUrl}/dashboard/billing?wallet=${result === "failed" ? "error" : "success"}`);
  } catch {
    return NextResponse.redirect(`${siteUrl}/dashboard/billing?wallet=error`);
  }
}
