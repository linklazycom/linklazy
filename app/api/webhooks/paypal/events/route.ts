import { publicLimit } from "@/lib/public-limit";
import { NextResponse } from "next/server";
import { verifyPaypalWebhook } from "@/lib/paypal/client";
import { captureCoversPayment, parseCaptureCompleted } from "@/lib/paypal/events";
import { finishOrderPayment, finishWalletTopup } from "@/lib/paypal/complete";
import { loadPaymentPg, markPaymentExecutedPg } from "@/lib/db/money/topup";

/**
 * Backup for the browser-return callback: if a buyer pays and then closes the tab, PayPal still
 * calls this URL with PAYMENT.CAPTURE.COMPLETED and the payment is finished the same way.
 * Batch C: AdminBolt PG only.
 *
 * Safety: nothing is processed unless PayPal itself confirms the call is genuine
 * (verify-webhook-signature with the configured webhook id). The payment row we wrote at
 * initiation decides who and how much; the event only proves that this PayPal order was really
 * paid. Replay/concurrency: there is no payment_webhook_events table in this schema, so the
 * payments row lock plus its one-time initiated -> ... transition (lib/db/money/topup.ts) is
 * the idempotency gate — a redelivered event, or one racing the browser callback, moves no
 * money twice. The event id is kept on the payment row for reconciliation; signature headers
 * and the raw body are never stored or logged.
 * Always answers 200 for a genuine event that needs no action, so PayPal does not retry it forever.
 */
export async function POST(request: Request) {
  // Every call costs one PayPal verification request, so a flood from one address is cut off first.
  const limited = publicLimit(request, "paypal_events", 120);
  if (limited) return limited;
  if (!process.env.PAYPAL_WEBHOOK_ID) {
    return NextResponse.json({ error: "PayPal webhook is not configured" }, { status: 503 });
  }

  const raw = await request.text();
  if (raw.length > 200_000) return NextResponse.json({ error: "Too large" }, { status: 413 });
  let event: unknown;
  try {
    event = JSON.parse(raw);
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const h = request.headers;
  const verified = await verifyPaypalWebhook(
    {
      authAlgo: h.get("paypal-auth-algo") ?? "",
      certUrl: h.get("paypal-cert-url") ?? "",
      transmissionId: h.get("paypal-transmission-id") ?? "",
      transmissionSig: h.get("paypal-transmission-sig") ?? "",
      transmissionTime: h.get("paypal-transmission-time") ?? "",
    },
    event
  );
  if (!verified) return NextResponse.json({ error: "Signature not verified" }, { status: 401 });

  const capture = parseCaptureCompleted(event);
  if (!capture) return NextResponse.json({ ok: true, ignored: true }); // another event type

  const pay = await loadPaymentPg("paypal", capture.paypalOrderId);
  if (!pay) return NextResponse.json({ ok: true, ignored: true }); // not one of ours, or ambiguous

  if (pay.status !== "initiated") return NextResponse.json({ ok: true, alreadyDone: true });

  // payments.amount is an integer column; new top-ups record the exact USD
  // asked for in raw_response.expected_usd. Older/order rows fall back to
  // the stored amount, exactly as before.
  const expectedUsd = Number(
    (pay.raw_response as { expected_usd?: unknown } | null)?.expected_usd ?? pay.amount
  );
  if (!Number.isFinite(expectedUsd) || expectedUsd <= 0 || !captureCoversPayment(capture, expectedUsd)) {
    // Paid less than expected: leave it "initiated" for an admin to reconcile.
    return NextResponse.json({ ok: true, ignored: "amount_mismatch" });
  }

  const eventId = (event as { id?: unknown } | null)?.id;
  try {
    await markPaymentExecutedPg(pay.id, {
      ...((pay.raw_response as Record<string, unknown> | null) ?? {}),
      captured: true,
      status: "COMPLETED",
      via: "webhook",
      ...(typeof eventId === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(eventId)
        ? { paypal_event_id: eventId }
        : {}),
    });

    if (pay.order_id) {
      await finishOrderPayment(null, pay, pay.order_id);
      return NextResponse.json({ ok: true, kind: "order" });
    }
    const result = await finishWalletTopup(null, pay, capture.paypalOrderId);
    if (result === "failed") return NextResponse.json({ error: "Could not credit the wallet" }, { status: 500 }); // PayPal will retry
    return NextResponse.json({ ok: true, kind: "wallet_topup", result });
  } catch {
    return NextResponse.json({ error: "Processing failed" }, { status: 500 }); // PayPal will retry
  }
}
