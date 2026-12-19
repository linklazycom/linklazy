import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Stripe Checkout via the REST API (no SDK dependency), following the
 * PayPal client pattern: env-only secret, generic errors, and the
 * payments row written at initiation is what the webhook trusts for
 * payer and amount — never Checkout metadata.
 */

function env(key: string) {
  const value = process.env[key];
  if (!value) throw new Error(`Missing required env var: ${key}`);
  return value;
}

export async function createStripeCheckoutSession({
  amountUsd,
  reference,
  successUrl,
  cancelUrl,
  customerEmail,
}: {
  amountUsd: number;
  reference: string;
  successUrl: string;
  cancelUrl: string;
  customerEmail?: string | null;
}): Promise<{ id: string; url: string }> {
  const body = new URLSearchParams({
    mode: "payment",
    success_url: successUrl,
    cancel_url: cancelUrl,
    client_reference_id: reference,
    "line_items[0][quantity]": "1",
    "line_items[0][price_data][currency]": "usd",
    "line_items[0][price_data][unit_amount]": String(Math.round(amountUsd * 100)),
    "line_items[0][price_data][product_data][name]": "LinkLazy wallet top-up",
    "metadata[reference]": reference,
  });
  if (customerEmail) body.set("customer_email", customerEmail);
  const response = await fetch("https://api.stripe.com/v1/checkout/sessions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env("STRIPE_SECRET_KEY")}`,
      "Content-Type": "application/x-www-form-urlencoded",
      "Idempotency-Key": reference,
    },
    body,
  });
  if (!response.ok) throw new Error(`Stripe session creation failed: ${response.status}`);
  const data = (await response.json()) as { id?: string; url?: string };
  if (!data.id || !data.url) throw new Error("Stripe did not return a checkout session");
  return { id: data.id, url: data.url };
}

/**
 * Verify a Stripe-Signature header against the raw request body
 * (HMAC-SHA256 of "<timestamp>.<payload>", 5-minute tolerance).
 * Any malformed input counts as not verified.
 */
export function verifyStripeSignature(
  payload: string,
  signatureHeader: string | null,
  secret: string | undefined,
  nowSeconds: number = Math.floor(Date.now() / 1000),
  toleranceSeconds = 300
): boolean {
  if (!signatureHeader || !secret) return false;
  let timestamp: number | null = null;
  const signatures: string[] = [];
  for (const part of signatureHeader.split(",")) {
    const [key, value] = part.split("=", 2);
    if (key === "t") timestamp = Number(value);
    else if (key === "v1" && value) signatures.push(value);
  }
  if (!timestamp || !Number.isFinite(timestamp) || signatures.length === 0) return false;
  if (Math.abs(nowSeconds - timestamp) > toleranceSeconds) return false;
  const expected = createHmac("sha256", secret).update(`${timestamp}.${payload}`).digest("hex");
  const expectedBuf = Buffer.from(expected, "utf8");
  return signatures.some((sig) => {
    const sigBuf = Buffer.from(sig, "utf8");
    return sigBuf.length === expectedBuf.length && timingSafeEqual(sigBuf, expectedBuf);
  });
}

/**
 * The paid Checkout total must cover the exact USD recorded at
 * initiation (raw_response.expected_usd), in USD. Amounts are compared
 * in cents to avoid float drift.
 */
export function stripeAmountMatches(
  expectedUsd: unknown,
  amountTotalCents: unknown,
  currency: unknown
): boolean {
  const expected = Number(expectedUsd);
  const paidCents = Number(amountTotalCents);
  if (!Number.isFinite(expected) || expected <= 0) return false;
  if (!Number.isFinite(paidCents) || paidCents <= 0) return false;
  if (String(currency ?? "").toLowerCase() !== "usd") return false;
  return paidCents + 1 >= Math.round(expected * 100);
}
