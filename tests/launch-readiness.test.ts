import test from "node:test";
import assert from "node:assert/strict";
import { evaluateLaunchReadiness, summarize, type LaunchInput } from "../lib/launch-readiness.ts";

const goodEnv = {
  PAYPAL_CLIENT_ID: "x", PAYPAL_CLIENT_SECRET: "y", PAYPAL_BASE_URL: "https://api-m.paypal.com", PAYPAL_WEBHOOK_ID: "w",
  BKASH_BASE_URL: "https://tokenized.pay.bka.sh/v1.2.0-beta", NEXT_PUBLIC_SITE_URL: "https://linklazy.com",
  RESEND_API_KEY: "r", EMAIL_FROM: "LinkLazy <no-reply@linklazy.com>", CRON_SECRET: "c", DATABASE_URL: "postgres://x", BETTER_AUTH_SECRET: "s",
  LINK_HASH_SECRET: "0123456789abcdef", OPENAI_API_KEY: "o", PROVIDER_KEY_ENCRYPTION_SECRET: "0123456789abcdef",
};
const goodData = { approvedSites: 150, verifiedSites: 120, testMoneyAccounts: [], pendingWithdrawals: 0, failedTasks7d: 0, cronProblems: 0, cronNever: 0, depositBonusOn: false, signupOpen: true, enabledAiProvidersWithKey: 1 };
const run = (over: Partial<LaunchInput["env"]> = {}, data: Partial<LaunchInput["data"]> = {}) => evaluateLaunchReadiness({ env: { ...goodEnv, ...over }, data: { ...goodData, ...data } });
const status = (checks: ReturnType<typeof run>, id: string) => checks.find((c) => c.id === id)!.status;

test("launch: a fully ready setup has no failures or warnings", () => {
  const s = summarize(run());
  assert.equal(s.fail, 0);
  assert.equal(s.warn, 0);
  assert.equal(s.ready, true);
});

test("launch: sandbox payment URLs block launch", () => {
  assert.equal(status(run({ PAYPAL_BASE_URL: "https://api-m.sandbox.paypal.com" }), "paypal_live"), "fail");
  assert.equal(status(run({ BKASH_BASE_URL: "https://tokenized.sandbox.bka.sh/v1.2.0-beta" }), "bkash_live"), "fail");
  assert.equal(status(run({ BKASH_BASE_URL: undefined }), "bkash_live"), "warn");
});

test("launch: site url, email and secrets", () => {
  assert.equal(status(run({ NEXT_PUBLIC_SITE_URL: "http://localhost:3000" }), "site_url"), "fail");
  // A leftover old-hosting preview address must still warn: production is
  // AdminBolt, and callbacks/emails are built from this URL.
  assert.equal(status(run({ NEXT_PUBLIC_SITE_URL: "https://linklazy.vercel.app" }), "site_url"), "warn");
  assert.equal(status(run({ RESEND_API_KEY: undefined }), "resend"), "fail");
  assert.equal(status(run({ CRON_SECRET: "" }), "cron_secret"), "fail");
  assert.equal(status(run({ PAYPAL_WEBHOOK_ID: undefined }), "paypal_webhook"), "warn");
  assert.equal(status(run({ DATABASE_URL: undefined }), "database"), "fail");
  assert.equal(status(run({ LINK_HASH_SECRET: undefined, PROVIDER_KEY_ENCRYPTION_SECRET: undefined }), "hash_secret"), "warn");
});

test("launch: large wallet balances are flagged as possible test money", () => {
  const checks = run({}, { testMoneyAccounts: [{ name: "Admin", balance: 500000 }, { name: "David", balance: 25000 }, { name: "Small", balance: 500 }] });
  assert.equal(status(checks, "test_money"), "fail");
  const detail = checks.find((c) => c.id === "test_money")!.detail;
  assert.match(detail, /2 account/);
  assert.ok(detail.includes("Admin") && !detail.includes("Small"));
  assert.equal(summarize(checks).ready, false);
});

test("launch: few listings, cron problems, closed signups are warnings or failures as appropriate", () => {
  assert.equal(status(run({}, { approvedSites: 12 }), "listings"), "warn");
  assert.equal(status(run({}, { cronProblems: 2 }), "crons"), "fail");
  assert.equal(status(run({}, { cronNever: 3 }), "crons"), "warn");
  assert.equal(status(run({}, { signupOpen: false }), "signup"), "warn");
  assert.equal(status(run({}, { pendingWithdrawals: 2 }), "pending_withdrawals"), "warn");
});

test("launch: AI is two independent checks (env niche fallback vs DB content/project provider)", () => {
  const detail = (checks: ReturnType<typeof run>, id: string) => checks.find((c) => c.id === id)!.detail;
  // The old single env-only check is gone.
  assert.equal(run().find((c) => c.id === "ai_key"), undefined);

  // Both configured.
  assert.equal(status(run(), "ai_niche_fallback"), "pass");
  assert.equal(status(run(), "ai_content_providers"), "pass");
  assert.match(detail(run({}, { enabledAiProvidersWithKey: 3 }), "ai_content_providers"), /3 enabled AI provider/);
  // Configured is never claimed as healthy.
  assert.match(detail(run(), "ai_niche_fallback"), /not tested/i);
  assert.match(detail(run(), "ai_content_providers"), /no provider was called/i);

  // Env key only: niche fallback passes, content/project AI still warns.
  const envOnly = run({}, { enabledAiProvidersWithKey: 0 });
  assert.equal(status(envOnly, "ai_niche_fallback"), "pass");
  assert.equal(status(envOnly, "ai_content_providers"), "warn");
  assert.match(detail(envOnly, "ai_content_providers"), /env key above does not cover this/i);

  // DB provider only: content/project passes, niche fallback still warns.
  const dbOnly = run({ OPENAI_API_KEY: undefined, GEMINI_API_KEY: undefined, ANTHROPIC_API_KEY: undefined });
  assert.equal(status(dbOnly, "ai_niche_fallback"), "warn");
  assert.equal(status(dbOnly, "ai_content_providers"), "pass");
  assert.match(detail(dbOnly, "ai_niche_fallback"), /keyword-only/i);

  // Neither.
  const neither = run(
    { OPENAI_API_KEY: undefined, PROVIDER_KEY_ENCRYPTION_SECRET: undefined },
    { enabledAiProvidersWithKey: 0 }
  );
  assert.equal(status(neither, "ai_niche_fallback"), "warn");
  assert.equal(status(neither, "ai_content_providers"), "warn");

  // Provider stored but the encryption secret missing/short/blank-padded:
  // the key cannot be decrypted, so it must not pass.
  for (const secret of [undefined, "", "short", "   0123456789   "]) {
    const checks = run({ PROVIDER_KEY_ENCRYPTION_SECRET: secret });
    assert.equal(status(checks, "ai_content_providers"), "warn", String(secret));
    assert.match(detail(checks, "ai_content_providers"), /cannot be decrypted/i);
  }
  // Exactly 16 characters is enough (lib/api-providers.ts).
  assert.equal(status(run({ PROVIDER_KEY_ENCRYPTION_SECRET: "0123456789abcdef" }), "ai_content_providers"), "pass");

  // Any one env key covers the niche fallback; blank does not.
  for (const k of ["OPENAI_API_KEY", "GEMINI_API_KEY", "ANTHROPIC_API_KEY"]) {
    const checks = run({ OPENAI_API_KEY: undefined, [k]: "x" });
    assert.equal(status(checks, "ai_niche_fallback"), "pass", k);
  }
  assert.equal(status(run({ OPENAI_API_KEY: "  " }), "ai_niche_fallback"), "warn");
});
