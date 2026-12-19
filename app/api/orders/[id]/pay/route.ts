import { NextResponse } from "next/server";
import { z } from "zod";
import { createBkashPayment } from "@/lib/bkash/client";
import { createPaypalOrder } from "@/lib/paypal/client";
import { createStripeCheckoutSession } from "@/lib/stripe/client";
import { requireOrderUser } from "@/lib/api/order-guard";

const paySchema = z.object({
  provider: z.enum(["bkash", "paypal", "stripe"]).default("bkash"),
});

/**
 * Start a bKash/PayPal payment for a pending_payment order. Price and
 * ownership come from the PG order row (buyer only); the initiated
 * payment row is de-duplicated by provider transaction id, so a
 * PayPal retry (same PayPal-Request-Id = order id) cannot leave two
 * rows for the webhook to choose between. Provider errors are never
 * returned raw — they can carry env-var names and provider bodies.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const gate = await requireOrderUser({ emailVerified: true });
  if ("response" in gate) return gate.response;
  const user = gate.user;

  const body = await request.json().catch(() => ({}));
  const parsed = paySchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid payment provider" }, { status: 400 });
  }
  const { provider } = parsed.data;
  const siteUrl = process.env.NEXT_PUBLIC_SITE_URL ?? "http://localhost:3000";

  try {
    const { getOrderForPayPg, bdtPerUsdPg, insertInitiatedPaymentPg } = await import(
      "@/lib/db/money/orders"
    );
    const order = await getOrderForPayPg(id, user.id);
    if (!order) return NextResponse.json({ error: "Not found" }, { status: 404 });
    if (order.orderType !== "paid" || order.status !== "pending_payment") {
      return NextResponse.json({ error: "This order isn't awaiting payment" }, { status: 400 });
    }
    if (!order.priceAmount) {
      return NextResponse.json({ error: "Order has no price set" }, { status: 400 });
    }

    if (provider === "paypal") {
      const rate = await bdtPerUsdPg();
      const usdAmount = Number((order.priceAmount / rate).toFixed(2));
      const payment = await createPaypalOrder({
        amount: usdAmount,
        reference: order.id,
        returnUrl: `${siteUrl}/api/webhooks/paypal?order_id=${order.id}`,
        cancelUrl: `${siteUrl}/dashboard/orders/${order.id}?payment=cancelled`,
      });
      await insertInitiatedPaymentPg({
        orderId: order.id,
        payerId: user.id,
        provider: "paypal",
        providerTxnId: payment.id,
        amount: usdAmount,
        currency: "USD",
        // payments.amount is an integer column, so a USD decimal is rounded
        // there (10.60 -> 11); keep the exact amount we asked PayPal for
        // (and the rate) here, and the callback / backup webhook verify
        // the capture against expected_usd, as wallet top-ups already do.
        rawResponse: { rate_bdt_per_usd: rate, expected_usd: usdAmount },
      });
      return NextResponse.json({ redirectUrl: payment.approvalUrl });
    }

    if (provider === "stripe") {
      // Stripe stays off until the account capability + keys are
      // confirmed (NEXT_PUBLIC_STRIPE_ENABLED=on in panel env).
      if (process.env.NEXT_PUBLIC_STRIPE_ENABLED !== "on") {
        return NextResponse.json({ error: "Card payment is not available yet." }, { status: 503 });
      }
      const rate = await bdtPerUsdPg();
      const usdAmount = Number((order.priceAmount / rate).toFixed(2));
      const session = await createStripeCheckoutSession({
        amountUsd: usdAmount,
        reference: `order-${order.id}-${Date.now()}`,
        successUrl: `${siteUrl}/dashboard/orders/${order.id}?payment=success`,
        cancelUrl: `${siteUrl}/dashboard/orders/${order.id}?payment=cancelled`,
        customerEmail: user.email,
      });
      await insertInitiatedPaymentPg({
        orderId: order.id,
        payerId: user.id,
        provider: "stripe",
        providerTxnId: session.id,
        amount: usdAmount,
        currency: "USD",
        rawResponse: { rate_bdt_per_usd: rate, expected_usd: usdAmount },
      });
      return NextResponse.json({ redirectUrl: session.url });
    }

    const payment = await createBkashPayment({
      amount: order.priceAmount,
      orderId: order.id,
      callbackURL: `${siteUrl}/api/webhooks/bkash?order_id=${order.id}`,
    });
    await insertInitiatedPaymentPg({
      orderId: order.id,
      payerId: user.id,
      provider: "bkash",
      providerTxnId: payment.paymentID,
      amount: order.priceAmount,
      currency: "BDT",
    });
    return NextResponse.json({ redirectUrl: payment.bkashURL });
  } catch {
    return NextResponse.json(
      { error: "Payment could not be started. Please try again." },
      { status: 502 }
    );
  }
}
