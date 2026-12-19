import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { stripeAmountMatches, verifyStripeSignature } from "@/lib/stripe/client";
import { BUSINESS } from "@/lib/business";

const SECRET = "whsec_test_secret_for_unit_tests";
const NOW = 1_800_000_000;

function signed(payload: string, timestamp: number, secret = SECRET) {
  const sig = createHmac("sha256", secret).update(`${timestamp}.${payload}`).digest("hex");
  return `t=${timestamp},v1=${sig}`;
}

test("stripe signature: valid header verifies", () => {
  const payload = JSON.stringify({ type: "checkout.session.completed" });
  assert.equal(verifyStripeSignature(payload, signed(payload, NOW), SECRET, NOW), true);
});

test("stripe signature: tampered payload, wrong secret and garbage fail", () => {
  const payload = JSON.stringify({ type: "checkout.session.completed" });
  assert.equal(verifyStripeSignature(payload + " ", signed(payload, NOW), SECRET, NOW), false);
  assert.equal(verifyStripeSignature(payload, signed(payload, NOW, "whsec_other"), SECRET, NOW), false);
  assert.equal(verifyStripeSignature(payload, "not-a-header", SECRET, NOW), false);
  assert.equal(verifyStripeSignature(payload, null, SECRET, NOW), false);
  assert.equal(verifyStripeSignature(payload, signed(payload, NOW), undefined, NOW), false);
});

test("stripe signature: old timestamp outside tolerance fails", () => {
  const payload = "{}";
  assert.equal(verifyStripeSignature(payload, signed(payload, NOW - 301), SECRET, NOW), false);
  assert.equal(verifyStripeSignature(payload, signed(payload, NOW - 299), SECRET, NOW), true);
});

test("stripe amount: exact and overpayment in USD pass, underpayment and wrong currency fail", () => {
  assert.equal(stripeAmountMatches(10.6, 1060, "usd"), true);
  assert.equal(stripeAmountMatches(10.6, 1100, "USD"), true);
  assert.equal(stripeAmountMatches(10.6, 1000, "usd"), false);
  assert.equal(stripeAmountMatches(10.6, 1060, "bdt"), false);
  assert.equal(stripeAmountMatches(undefined, 1060, "usd"), false);
  assert.equal(stripeAmountMatches(10.6, undefined, "usd"), false);
  assert.equal(stripeAmountMatches(0, 0, "usd"), false);
});

test("legal entity is PinMentor LLC everywhere in code", () => {
  assert.equal(BUSINESS.legalName, "PinMentor LLC");
  for (const file of [
    "lib/business.ts",
    "app/api/wallet/topup/route.ts",
    "app/api/webhooks/stripe/route.ts",
    "app/(dashboard)/dashboard/billing/page.tsx",
  ]) {
    assert.ok(!readFileSync(file, "utf8").includes("LinkLazy LLC"), file);
  }
});

test("stripe webhook trusts the payments row, never metadata", () => {
  const route = readFileSync("app/api/webhooks/stripe/route.ts", "utf8");
  assert.ok(route.includes("verifyStripeSignature"));
  assert.ok(route.includes('loadPaymentPg("stripe"'));
  assert.ok(route.includes("stripeAmountMatches"));
  assert.ok(!route.includes(".metadata"), "metadata must not be read for payer/amount");
});
