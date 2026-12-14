import { randomUUID } from "node:crypto";
import { decideCharge, type UsagePricing } from "@/lib/usage/pricing";
import { money, type UsageActionId } from "@/lib/usage/actions";
import { getUsagePricing } from "@/lib/usage/server";
import type { UsageDebitRow, UsageRefundRow } from "@/lib/db/money/usage";

/**
 * Wallet charging for paid actions (Batch 14; Batch E4a: AdminBolt
 * PostgreSQL only — no flag, no fallback, no dynamic database-function
 * dispatch). All money movement happens inside lib/db/money/usage.ts,
 * the verified mirror of the old SQL 042 debit/refund: one transaction
 * for the usage row + wallet ledger/balance, advisory-locked free quota,
 * idempotency key, exactly-once refund. This file only decides WHAT to
 * charge (server-side prices; a client-sent price is never used to
 * charge) and turns results into messages. The pg driver is
 * lazy-imported, so tests inject a fake store and stay database-free.
 *
 * Tested in tests/usage-charge.test.ts with a fake store.
 */
export interface UsageCtx {
  userId: string;
  isAdmin: boolean;
}

export interface ChargeOptions {
  /** One value per user action (e.g. a UUID made when the button is clicked). Re-sending it never charges twice. */
  requestId?: string | null;
  /** The price the user saw. If the real price is higher the request is refused so nobody pays more than they were shown. */
  expectedPrice?: number | null;
}

export type ChargeOk = {
  ok: true;
  /** null when nothing was recorded (charging off, price 0, or an admin). */
  chargeId: string | null;
  /** Wallet units taken (0 when free). */
  amount: number;
  free: boolean;
  /** The list price at the time. */
  price: number;
};

export type ChargeFail = {
  ok: false;
  status: 400 | 402 | 409 | 500;
  code: "insufficient" | "duplicate" | "price_changed" | "invalid_request" | "failed";
  error: string;
  price?: number;
};

export interface UsageDebitInput {
  userId: string;
  action: string;
  amount: number;
  key: string;
  freePerDay: number;
}

export interface ChargeDeps {
  debit?: (input: UsageDebitInput) => Promise<UsageDebitRow>;
  refund?: (chargeId: string, reason: string) => Promise<UsageRefundRow>;
  pricing?: () => Promise<UsagePricing>;
  newKey?: () => string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isRequestId = (v: unknown): v is string => typeof v === "string" && UUID_RE.test(v);

const defaultDebit: NonNullable<ChargeDeps["debit"]> = async (input) =>
  (await import("@/lib/db/money/usage")).usageChargeDebitPg(input);
const defaultRefund: NonNullable<ChargeDeps["refund"]> = async (chargeId, reason) =>
  (await import("@/lib/db/money/usage")).usageChargeRefundPg(chargeId, reason);

export async function chargeUsage(ctx: UsageCtx, action: UsageActionId, opts: ChargeOptions = {}, deps: ChargeDeps = {}): Promise<ChargeOk | ChargeFail> {
  const pricing = await (deps.pricing ?? getUsagePricing)();
  const d = decideCharge(pricing, action);

  // Admins, switched-off charging and price 0 never touch the wallet.
  if (ctx.isAdmin || !d.charge) return { ok: true, chargeId: null, amount: 0, free: true, price: d.price };

  if (opts.expectedPrice !== undefined && opts.expectedPrice !== null && opts.expectedPrice < d.price) {
    return { ok: false, status: 409, code: "price_changed", price: d.price, error: `The price changed to ${money(d.price)}. Please review it and try again.` };
  }
  if (opts.requestId !== undefined && opts.requestId !== null && !isRequestId(opts.requestId)) {
    return { ok: false, status: 400, code: "invalid_request", error: "Invalid request." };
  }
  const key = opts.requestId ?? (deps.newKey ?? randomUUID)();

  let row: UsageDebitRow;
  try {
    row = await (deps.debit ?? defaultDebit)({ userId: ctx.userId, action, amount: d.price, key, freePerDay: d.freePerDay });
  } catch {
    return { ok: false, status: 500, code: "failed", error: "Could not process the payment. You were not charged." };
  }
  if (!row || typeof row.r_ok !== "boolean") {
    console.error("usage charge debit failed: no result");
    return { ok: false, status: 500, code: "failed", error: "Could not process the payment. You were not charged." };
  }
  if (row.r_ok) return { ok: true, chargeId: row.r_charge_id, amount: row.r_charged, free: row.r_is_free, price: d.price };

  switch (row.r_code) {
    case "duplicate":
      return { ok: false, status: 409, code: "duplicate", error: "This request was already processed. You were not charged again." };
    case "insufficient":
      return { ok: false, status: 402, code: "insufficient", price: d.price, error: `Not enough wallet balance. This costs ${money(d.price)}.` };
    case "invalid":
      return { ok: false, status: 400, code: "invalid_request", error: "Invalid request." };
    default:
      // Code only: database detail never reaches the log line or the user.
      console.error("usage charge debit refused:", row.r_code ?? "unknown");
      return { ok: false, status: 500, code: "failed", error: "Could not process the payment. You were not charged." };
  }
}

/** Gives a charge back (money, or the free use). Safe to call twice. Returns false only if the refund itself failed. */
export async function refundUsage(chargeId: string | null, reason: string, deps: Pick<ChargeDeps, "refund"> = {}): Promise<boolean> {
  if (!chargeId) return true;
  try {
    const row = await (deps.refund ?? defaultRefund)(chargeId, reason.slice(0, 200));
    if (!row?.r_ok) {
      // Never swallow silently: Admin > Usage pricing lists unrefunded charges so support can fix them.
      console.error("usage charge refund failed for", chargeId);
      return false;
    }
    return true;
  } catch {
    console.error("usage charge refund threw for", chargeId);
    return false;
  }
}
