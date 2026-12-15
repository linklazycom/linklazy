/**
 * Pre-launch checks (Batch 22). Pure: takes the environment flags and a few database numbers and
 * answers "is this ready for real customers?". Tested in tests/launch-readiness.test.ts.
 * Secret VALUES are never read here; only whether they are set (the caller passes plain strings for
 * non-secret settings such as base URLs).
 */
export type CheckStatus = "pass" | "warn" | "fail";

export interface Check {
  id: string;
  group: "Payments" | "Site & email" | "Data" | "Operations";
  label: string;
  status: CheckStatus;
  detail: string;
}

export interface LaunchInput {
  env: Record<string, string | undefined>;
  data: {
    approvedSites: number;
    verifiedSites: number;
    testMoneyAccounts: { name: string; balance: number }[]; // accounts holding a large balance
    pendingWithdrawals: number;
    failedTasks7d: number;
    cronProblems: number; // late or failing
    cronNever: number; // no run recorded yet
    depositBonusOn: boolean;
    signupOpen: boolean;
    // COUNT of api_providers rows with kind=ai, enabled, and a stored
    // encrypted key. A number only — key material never leaves the query.
    enabledAiProvidersWithKey: number;
  };
}

export const TEST_MONEY_THRESHOLD = 10_000; // BDT; any account holding more than this is listed for review
export const LISTING_TARGET = 100;

const set = (v: string | undefined) => !!v && v.trim().length > 0;

export function evaluateLaunchReadiness({ env, data }: LaunchInput): Check[] {
  const c: Check[] = [];
  const add = (id: string, group: Check["group"], label: string, status: CheckStatus, detail: string) => c.push({ id, group, label, status, detail });

  // ---- Payments ----
  const paypal = (env.PAYPAL_BASE_URL ?? "").trim();
  if (!set(env.PAYPAL_CLIENT_ID) || !set(env.PAYPAL_CLIENT_SECRET)) add("paypal_keys", "Payments", "PayPal keys", "fail", "PAYPAL_CLIENT_ID / PAYPAL_CLIENT_SECRET missing on the server.");
  else add("paypal_keys", "Payments", "PayPal keys", "pass", "Client id and secret are set.");
  if (paypal === "https://api-m.paypal.com") add("paypal_live", "Payments", "PayPal is in LIVE mode", "pass", "PAYPAL_BASE_URL points to the live PayPal.");
  else if (/sandbox/i.test(paypal)) add("paypal_live", "Payments", "PayPal is in LIVE mode", "fail", "PAYPAL_BASE_URL is the SANDBOX. Real customers could not pay. Switch to https://api-m.paypal.com with live keys before launch.");
  else add("paypal_live", "Payments", "PayPal is in LIVE mode", "warn", "PAYPAL_BASE_URL is not set to the live address.");
  add("paypal_webhook", "Payments", "PayPal backup webhook", set(env.PAYPAL_WEBHOOK_ID) ? "pass" : "warn", set(env.PAYPAL_WEBHOOK_ID) ? "PAYPAL_WEBHOOK_ID is set (remember: the LIVE webhook has a different ID from the sandbox one)." : "PAYPAL_WEBHOOK_ID not set: a buyer who pays and closes the tab will not be completed automatically.");
  const bkash = (env.BKASH_BASE_URL ?? "").trim();
  if (!set(bkash)) add("bkash_live", "Payments", "bKash", "warn", "bKash is not configured (fine only if you will not offer bKash at launch).");
  else if (/sandbox/i.test(bkash)) add("bkash_live", "Payments", "bKash is in LIVE mode", "fail", "BKASH_BASE_URL is a SANDBOX address. Use the live URL and live credentials.");
  else add("bkash_live", "Payments", "bKash is in LIVE mode", "pass", "BKASH_BASE_URL is not a sandbox address.");

  // ---- Site & email ----
  const site = (env.NEXT_PUBLIC_SITE_URL ?? "").trim();
  if (!/^https:\/\//.test(site) || /localhost|127\.0\.0\.1/.test(site)) add("site_url", "Site & email", "NEXT_PUBLIC_SITE_URL", "fail", "Must be your real https:// domain (payment callbacks and emails are built from it).");
  else if (/\.vercel\.app/.test(site)) add("site_url", "Site & email", "NEXT_PUBLIC_SITE_URL", "warn", "Still an old hosting preview address, not your own domain. Switch to your own domain before launch.");
  else add("site_url", "Site & email", "NEXT_PUBLIC_SITE_URL", "pass", "Real https domain.");
  add("resend", "Site & email", "Email sending (Resend)", set(env.RESEND_API_KEY) && set(env.EMAIL_FROM) ? "pass" : "fail", set(env.RESEND_API_KEY) && set(env.EMAIL_FROM) ? "Key and sender are set. Use Admin > Operations > Email to confirm DNS and a test mail." : "RESEND_API_KEY or EMAIL_FROM missing: no order, payout or alert emails will go out.");
  add("cron_secret", "Site & email", "CRON_SECRET", set(env.CRON_SECRET) ? "pass" : "fail", set(env.CRON_SECRET) ? "Set." : "Missing: scheduled jobs are refused.");
  add("database", "Site & email", "Database & auth secrets", set(env.DATABASE_URL) && set(env.BETTER_AUTH_SECRET) ? "pass" : "fail", set(env.DATABASE_URL) && set(env.BETTER_AUTH_SECRET) ? "DATABASE_URL and BETTER_AUTH_SECRET are set." : "DATABASE_URL or BETTER_AUTH_SECRET missing: the AdminBolt PostgreSQL app cannot run.");
  const hash = (env.LINK_HASH_SECRET ?? "").length >= 16 || (env.PROVIDER_KEY_ENCRYPTION_SECRET ?? "").length >= 16;
  add("hash_secret", "Site & email", "Short-link visitor hashing", hash ? "pass" : "warn", hash ? "A secret is available." : "No LINK_HASH_SECRET (16+ chars): unique-visitor counting is switched off.");
  // Two separate AI setups, checked separately — one being configured says
  // nothing about the other, and neither check proves a key actually works
  // (no provider is called here), only that it is configured.
  // (1) The buyer-scan AI niche fallback (lib/ai-niche-detect.ts) reads
  // plain env keys.
  const nicheAi = ["OPENAI_API_KEY", "GEMINI_API_KEY", "ANTHROPIC_API_KEY"].some((k) => set(env[k]));
  add("ai_niche_fallback", "Site & email", "AI niche fallback (env key)", nicheAi ? "pass" : "warn", nicheAi ? "At least one of OPENAI_API_KEY / GEMINI_API_KEY / ANTHROPIC_API_KEY is set. Configured only: the key is not tested here, so an invalid or out-of-credit key would still pass." : "No OPENAI_API_KEY / GEMINI_API_KEY / ANTHROPIC_API_KEY set: the buyer scan's AI niche fallback cannot run and niche detection stays keyword-only. This says nothing about the content/project AI below.");
  // (2) Content/project AI uses Admin > API providers rows (kind=ai,
  // enabled, encrypted key stored — e.g. OpenRouter through the
  // OpenAI-compatible adapter), decrypted with
  // PROVIDER_KEY_ENCRYPTION_SECRET (>= 16 chars, as
  // lib/api-providers.ts isEncryptionConfigured requires).
  const providerSecret = (env.PROVIDER_KEY_ENCRYPTION_SECRET ?? "").trim().length >= 16;
  const providers = data.enabledAiProvidersWithKey;
  if (providers > 0 && providerSecret) add("ai_content_providers", "Site & email", "Content/project AI provider", "pass", `${providers} enabled AI provider(s) with a stored key in Admin > API providers, and PROVIDER_KEY_ENCRYPTION_SECRET is set. Configured only: no provider was called, so use "Test connection" there to prove the key and model actually work.`);
  else if (providers > 0) add("ai_content_providers", "Site & email", "Content/project AI provider", "warn", `${providers} enabled AI provider(s) with a stored key, but PROVIDER_KEY_ENCRYPTION_SECRET is missing or under 16 characters: the stored key cannot be decrypted, so content/project AI will not work.`);
  else if (providerSecret) add("ai_content_providers", "Site & email", "Content/project AI provider", "warn", "PROVIDER_KEY_ENCRYPTION_SECRET is set, but no AI provider in Admin > API providers is both enabled and holding a stored key: content/project AI will not work (fine only if those tools are switched off). An env key above does not cover this.");
  else add("ai_content_providers", "Site & email", "Content/project AI provider", "warn", "No enabled AI provider with a stored key in Admin > API providers, and PROVIDER_KEY_ENCRYPTION_SECRET is missing or under 16 characters: content/project AI will not work (fine only if those tools are switched off).");
  add("signup", "Site & email", "Sign-ups", data.signupOpen ? "pass" : "warn", data.signupOpen ? "Open." : "Sign-ups are CLOSED (Admin > Settings). Open them when you launch.");

  // ---- Data ----
  const big = data.testMoneyAccounts.filter((a) => a.balance > TEST_MONEY_THRESHOLD);
  if (big.length > 0) {
    const sum = big.reduce((s, a) => s + a.balance, 0);
    add("test_money", "Data", "Test money in wallets", "fail", `${big.length} account(s) hold more than ৳${TEST_MONEY_THRESHOLD.toLocaleString()} (total ৳${sum.toLocaleString()}): ${big.map((a) => `${a.name} ৳${a.balance.toLocaleString()}`).join(", ")}. If this is fake test money it could be withdrawn. Clear it with docs/LAUNCH_CLEANUP.md before launch.`);
  } else add("test_money", "Data", "Test money in wallets", "pass", "No account holds a large balance.");
  add("pending_withdrawals", "Data", "Pending withdrawal requests", data.pendingWithdrawals === 0 ? "pass" : "warn", data.pendingWithdrawals === 0 ? "None." : `${data.pendingWithdrawals} request(s) waiting: review them (and reject test ones) before clearing balances.`);
  add("listings", "Data", `Approved listings (target ${LISTING_TARGET}+)`, data.approvedSites >= LISTING_TARGET ? "pass" : "warn", `${data.approvedSites} approved, ${data.verifiedSites} with verified DR.${data.approvedSites >= LISTING_TARGET ? "" : " A thin marketplace makes a weak first impression."}`);
  add("bonus_state", "Data", "Deposit bonus", "pass", data.depositBonusOn ? "ON: confirm the terms (Admin > Deposit bonus) are what you want at launch." : "OFF.");

  // ---- Operations ----
  add("crons", "Operations", "Scheduled jobs", data.cronProblems > 0 ? "fail" : data.cronNever > 0 ? "warn" : "pass", data.cronProblems > 0 ? `${data.cronProblems} job(s) late or failing: see Admin > Operations.` : data.cronNever > 0 ? `${data.cronNever} job(s) have not run yet (normal right after deploy; recheck after a day).` : "All jobs ran on time.");
  add("failed_tasks", "Operations", "Failed background tasks (7 days)", data.failedTasks7d === 0 ? "pass" : "warn", data.failedTasks7d === 0 ? "None." : `${data.failedTasks7d} failed: see Admin > Operations.`);
  return c;
}

export function summarize(checks: Check[]) {
  const fail = checks.filter((x) => x.status === "fail").length;
  const warn = checks.filter((x) => x.status === "warn").length;
  return { fail, warn, pass: checks.length - fail - warn, ready: fail === 0 };
}
