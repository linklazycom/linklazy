import { NextResponse } from "next/server";
import { z } from "zod";
import { getGuardUser } from "@/lib/auth/guard";
import { createBkashPayment } from "@/lib/bkash/client";
import { createPaypalOrder } from "@/lib/paypal/client";
import { createStripeCheckoutSession } from "@/lib/stripe/client";
import { getBdtPerUsd } from "@/lib/exchange-rate";
import { insertInitiatedPaymentPg } from "@/lib/db/money/orders";

const topupSchema = z.object({
  amount: z.coerce.number().int().min(50, "Minimum top-up is ৳50").max(50000, "Maximum top-up is ৳50,000"),
  provider: z.enum(["bkash", "paypal", "stripe"]).default("bkash"),
});

/**
 * Start a wallet top-up (Batch C: better-auth identity + AdminBolt PG).
 * The payer is always the session user; the payments row written here is
 * the only thing the callbacks trust for payer and amount.
 */
export async function POST(request: Request) {
  const { user } = await getGuardUser();
  if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
  if (user.isBanned || user.isSuspended) {
    return NextResponse.json({ error: "Your account cannot top up a wallet." }, { status: 403 });
  }
  if (!user.emailVerified) {
    return NextResponse.json(
      { error: "Please verify your email before topping up your wallet." },
      { status: 403 }
    );
  }

  const body = await request.json().catch(() => null);
  const parsed = topupSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.flatten().fieldErrors }, { status: 400 });
  }
  const { amount, provider } = parsed.data;
  const siteUrl = process.env.NEXT_PUBLIC_SITE_URL ?? "http://localhost:3000";

  try {
    if (provider === "paypal") {
      const bdtPerUsd = await getBdtPerUsd();
      const usdAmount = Number((amount / bdtPerUsd).toFixed(2));
      if (!(usdAmount > 0)) {
        return NextResponse.json({ error: "Payment could not be started." }, { status: 502 });
      }
      const payment = await createPaypalOrder({
        amount: usdAmount,
        reference: `wallet-${user.id}-${Date.now()}`,
        returnUrl: `${siteUrl}/api/webhooks/paypal?kind=wallet_topup&user_id=${user.id}&amount=${amount}`,
        cancelUrl: `${siteUrl}/dashboard/billing?wallet=cancelled`,
      });
      await insertInitiatedPaymentPg({
        payerId: user.id,
        provider: "paypal",
        providerTxnId: payment.id,
        amount: usdAmount,
        currency: "USD",
        creditAmountBdt: amount,
        // payments.amount is an integer column, so a USD decimal is rounded
        // there; keep the exact amount we asked PayPal for (and the rate)
        // here, and the webhook verifies the capture against expected_usd.
        rawResponse: { rate_bdt_per_usd: bdtPerUsd, expected_usd: usdAmount },
      });
      return NextResponse.json({ redirectUrl: payment.approvalUrl });
    }

    if (provider === "stripe") {
      // Stripe stays off until the account capability + keys are
      // confirmed (NEXT_PUBLIC_STRIPE_ENABLED=on in panel env).
      if (process.env.NEXT_PUBLIC_STRIPE_ENABLED !== "on") {
        return NextResponse.json({ error: "Card payment is not available yet." }, { status: 503 });
      }
      const bdtPerUsd = await getBdtPerUsd();
      const usdAmount = Number((amount / bdtPerUsd).toFixed(2));
      if (!(usdAmount > 0)) {
        return NextResponse.json({ error: "Payment could not be started." }, { status: 502 });
      }
      const session = await createStripeCheckoutSession({
        amountUsd: usdAmount,
        reference: `wallet-${user.id}-${Date.now()}`,
        successUrl: `${siteUrl}/dashboard/billing?wallet=success`,
        cancelUrl: `${siteUrl}/dashboard/billing?wallet=cancelled`,
        customerEmail: user.email,
      });
      await insertInitiatedPaymentPg({
        payerId: user.id,
        provider: "stripe",
        providerTxnId: session.id,
        amount: usdAmount,
        currency: "USD",
        creditAmountBdt: amount,
        rawResponse: { rate_bdt_per_usd: bdtPerUsd, expected_usd: usdAmount },
      });
      return NextResponse.json({ redirectUrl: session.url });
    }

    const payment = await createBkashPayment({
      amount,
      orderId: `wallet-${user.id}-${Date.now()}`,
      callbackURL: `${siteUrl}/api/webhooks/bkash?kind=wallet_topup&user_id=${user.id}&amount=${amount}`,
    });
    // Record the pending payment so the callback can look it up by provider_txn_id.
    await insertInitiatedPaymentPg({
      payerId: user.id,
      provider: "bkash",
      providerTxnId: payment.paymentID,
      amount,
      currency: "BDT",
      creditAmountBdt: amount,
    });
    return NextResponse.json({ redirectUrl: payment.bkashURL });
  } catch {
    // Generic on purpose: provider/DB errors must not reach the client.
    return NextResponse.json({ error: "Payment could not be started. Please try again." }, { status: 502 });
  }
}
