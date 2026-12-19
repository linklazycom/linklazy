import { NextResponse } from "next/server";
import { stripeAmountMatches, verifyStripeSignature } from "@/lib/stripe/client";
import { finishStripeWalletTopup } from "@/lib/stripe/complete";
import { claimOrderPaymentPg, loadPaymentPg, markPaymentExecutedPg } from "@/lib/db/money/topup";

/**
 * Stripe webhook (wallet top-up). Trust comes from the Stripe-Signature
 * HMAC over the raw body plus the payments row written at initiation:
 * the Checkout Session id must match that row, and amount_total /
 * currency must cover raw_response.expected_usd. Checkout metadata fields are never read
 * for payer or amount. Replay is safe: only the initiated -> released
 * transition moves money (lib/db/money/topup.ts).
 */

type StripeEvent = {
  type?: string;
  data?: {
    object?: {
      id?: string;
      payment_status?: string;
      amount_total?: number;
      currency?: string;
    };
  };
};

export async function POST(request: Request) {
  const payload = await request.text();
  const verified = verifyStripeSignature(
    payload,
    request.headers.get("stripe-signature"),
    process.env.STRIPE_WEBHOOK_SECRET
  );
  if (!verified) return NextResponse.json({ error: "Invalid signature" }, { status: 400 });

  let event: StripeEvent;
  try {
    event = JSON.parse(payload) as StripeEvent;
  } catch {
    return NextResponse.json({ error: "Invalid payload" }, { status: 400 });
  }

  if (event.type !== "checkout.session.completed") {
    return NextResponse.json({ received: true });
  }
  const session = event.data?.object;
  if (!session?.id || session.payment_status !== "paid") {
    return NextResponse.json({ received: true });
  }

  try {
    const pay = await loadPaymentPg("stripe", session.id, null);
    if (!pay || !pay.payer_id || (!pay.credit_amount_bdt && !pay.order_id)) {
      // Unknown/ambiguous session: acknowledge so Stripe stops retrying;
      // an admin reconciles from the dashboard if money actually moved.
      return NextResponse.json({ received: true });
    }
    if (pay.status === "released" || pay.status === "held_escrow") {
      return NextResponse.json({ received: true });
    }
    if (pay.status !== "initiated") return NextResponse.json({ received: true });

    const expectedUsd = (pay.raw_response as { expected_usd?: unknown } | null)?.expected_usd;
    if (!stripeAmountMatches(expectedUsd, session.amount_total, session.currency)) {
      // Paid amount does not cover what we asked for: credit nothing,
      // leave the row initiated for admin reconciliation.
      return NextResponse.json({ received: true });
    }

    await markPaymentExecutedPg(pay.id, {
      ...(pay.raw_response ?? {}),
      captured: true,
      status: session.payment_status,
    });
    const outcome = pay.order_id
      ? await claimOrderPaymentPg(pay.id, pay.order_id)
      : await finishStripeWalletTopup(pay, session.id);
    if (outcome === "failed") {
      // Ask Stripe to retry: the row is still initiated.
      return NextResponse.json({ error: "Processing failed" }, { status: 500 });
    }
    return NextResponse.json({ received: true });
  } catch {
    return NextResponse.json({ error: "Processing failed" }, { status: 500 });
  }
}
