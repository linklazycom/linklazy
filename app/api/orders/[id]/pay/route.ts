import { NextResponse } from "next/server";
import { z } from "zod";
import { createClient } from "@/lib/supabase/server";
import { createBkashPayment } from "@/lib/bkash/client";
import { createPaypalOrder } from "@/lib/paypal/client";
import { getBdtPerUsd } from "@/lib/exchange-rate";
import { isDbWritesEnabled } from "@/lib/db/flag";

const paySchema = z.object({
  provider: z.enum(["bkash", "paypal"]).default("bkash"),
});

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
  if (!user.email_confirmed_at) {
    return NextResponse.json(
      { error: "Please verify your email before paying for an order." },
      { status: 403 }
    );
  }

  const body = await request.json().catch(() => ({}));
  const parsed = paySchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid payment provider" }, { status: 400 });
  }
  const { provider } = parsed.data;

  // Price/ownership always from the DB row (PG when DB_WRITES=on).
  const order = isDbWritesEnabled()
    ? await (await import("@/lib/db/money/orders")).getOrderForPayPg(id, user.id).then((o) =>
        o ? { id: o.id, buyer_id: o.buyerId, order_type: o.orderType, status: o.status, price_amount: o.priceAmount } : null
      )
    : (await supabase.from("orders").select("*").eq("id", id).single()).data;
  if (!order || order.buyer_id !== user.id) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }
  if (order.order_type !== "paid" || order.status !== "pending_payment") {
    return NextResponse.json({ error: "This order isn't awaiting payment" }, { status: 400 });
  }
  if (!order.price_amount) {
    return NextResponse.json({ error: "Order has no price set" }, { status: 400 });
  }

  const siteUrl = process.env.NEXT_PUBLIC_SITE_URL ?? "http://localhost:3000";

  if (provider === "paypal") {
    try {
      const rate = isDbWritesEnabled()
        ? await (await import("@/lib/db/money/orders")).bdtPerUsdPg()
        : await getBdtPerUsd(supabase);
      const usdAmount = Number((order.price_amount / rate).toFixed(2));

      const payment = await createPaypalOrder({
        amount: usdAmount,
        reference: order.id,
        returnUrl: `${siteUrl}/api/webhooks/paypal?order_id=${order.id}`,
        cancelUrl: `${siteUrl}/dashboard/orders/${order.id}?payment=cancelled`,
      });

      if (isDbWritesEnabled()) {
        const { insertInitiatedPaymentPg } = await import("@/lib/db/money/orders");
        await insertInitiatedPaymentPg({
          orderId: order.id, payerId: user.id, provider: "paypal", providerTxnId: payment.id,
          amount: usdAmount, currency: "USD", rawResponse: { rate_bdt_per_usd: rate },
        });
      } else {
        await supabase.from("payments").insert({
          order_id: order.id,
          payer_id: user.id,
          provider: "paypal",
          provider_txn_id: payment.id,
          amount: usdAmount,
          currency: "USD",
          status: "initiated",
          // Audit: the BDT-per-USD rate this USD amount was computed with.
          raw_response: { rate_bdt_per_usd: rate },
        });
      }

      return NextResponse.json({ redirectUrl: payment.approvalUrl });
    } catch (err) {
      return NextResponse.json(
        { error: `Payment could not be started: ${(err as Error).message}` },
        { status: 502 }
      );
    }
  }

  try {
    const payment = await createBkashPayment({
      amount: order.price_amount,
      orderId: order.id,
      callbackURL: `${siteUrl}/api/webhooks/bkash?order_id=${order.id}`,
    });

    if (isDbWritesEnabled()) {
      const { insertInitiatedPaymentPg } = await import("@/lib/db/money/orders");
      await insertInitiatedPaymentPg({
        orderId: order.id, payerId: user.id, provider: "bkash", providerTxnId: payment.paymentID,
        amount: order.price_amount, currency: "BDT",
      });
    } else {
      await supabase.from("payments").insert({
        order_id: order.id,
        payer_id: user.id,
        provider: "bkash",
        provider_txn_id: payment.paymentID,
        amount: order.price_amount,
        currency: "BDT",
        status: "initiated",
      });
    }

    return NextResponse.json({ redirectUrl: payment.bkashURL });
  } catch (err) {
    return NextResponse.json(
      { error: `Payment could not be started: ${(err as Error).message}` },
      { status: 502 }
    );
  }
}
