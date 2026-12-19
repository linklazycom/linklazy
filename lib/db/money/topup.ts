import { and, eq, inArray, sql } from "drizzle-orm";
import { getDb } from "@/lib/db/client";
import { orders, payments, profiles, siteSettings, walletBonuses } from "@/lib/db/schema";
import {
  BONUS_CLAWBACK_NOTE_PREFIX,
  BONUS_SETTING_KEYS,
  clawbackAmount,
  computeBonus,
  resolveBonusSettings,
} from "@/lib/deposit-bonus";
import { MoneyError, adjustWalletTx, creditWithFallbackTx, type Tx } from "./wallet";

/**
 * Wallet top-up credit + deposit bonus on PG (Batch C: the only path).
 * There is no payment_webhook_events table in this schema, so webhook /
 * callback replay protection is the payments row itself: it is locked
 * SELECT ... FOR UPDATE and only the initiated -> released (top-up) or
 * initiated -> held_escrow (order) transition moves money, in the same
 * transaction as the wallet credit + ledger. A replay, a concurrent
 * duplicate, or the browser callback racing the backup webhook therefore
 * credits nothing a second time, and a failed credit rolls the claim back
 * so the provider retry can still succeed. Amount/payer/provider always
 * come from the payments row we wrote at initiation, never from callback
 * parameters.
 */

export type TopupOutcome = "credited" | "already" | "failed";

async function claimAndCreditTx(
  tx: Tx,
  paymentId: string,
  provider: string,
  providerTxnId: string,
  notes: string
): Promise<TopupOutcome> {
  const rows = await tx.select().from(payments).where(eq(payments.id, paymentId)).for("update");
  const pay = rows[0];
  if (!pay || !pay.payerId || !pay.creditAmountBdt) return "failed";
  // The confirmed provider transaction must be the one this row was opened
  // for — a verified callback for another payment can never credit this row.
  if (pay.provider !== provider || (pay.providerTxnId && pay.providerTxnId !== providerTxnId)) return "failed";
  if (pay.status === "released") return "already";
  if (pay.status !== "initiated") return "failed";
  const amount = Number(pay.creditAmountBdt);
  if (!Number.isFinite(amount) || amount <= 0) return "failed";
  await tx.update(payments).set({ status: "released" }).where(eq(payments.id, pay.id));
  await adjustWalletTx(tx, {
    userId: pay.payerId,
    delta: amount,
    type: "topup",
    notes,
    provider,
    providerTxnId,
  });
  return "credited";
}

/** PayPal path: payment row already identified by the caller. */
export async function finishWalletTopupPg(input: {
  paymentId: string;
  provider: "bkash" | "paypal" | "stripe";
  providerTxnId: string;
  notes: string;
}): Promise<TopupOutcome> {
  try {
    return await getDb().transaction((tx) =>
      claimAndCreditTx(tx, input.paymentId, input.provider, input.providerTxnId, input.notes)
    );
  } catch {
    return "failed"; // tx rolled back; payment still initiated, callback can retry
  }
}

/** Read-only payment lookup for webhook pre-checks (status/amount/payer). */
export async function loadPaymentPg(provider: "bkash" | "paypal" | "stripe", providerTxnId: string, orderId?: string | null) {
  const rows = await getDb()
    .select()
    .from(payments)
    .where(
      and(
        eq(payments.provider, provider),
        eq(payments.providerTxnId, providerTxnId),
        ...(orderId ? [eq(payments.orderId, orderId)] : [])
      )
    );
  // provider_txn_id has no unique constraint in the schema: if it ever
  // matches more than one row the payment is ambiguous, so refuse to act
  // on it (an admin reconciles) instead of guessing which row was paid.
  if (rows.length !== 1) return null;
  const pay = rows[0];
  return {
    id: pay.id,
    status: pay.status,
    amount: pay.amount,
    payer_id: pay.payerId,
    credit_amount_bdt: pay.creditAmountBdt === null ? null : Number(pay.creditAmountBdt),
    raw_response: pay.rawResponse as Record<string, unknown> | null,
    order_id: pay.orderId,
  };
}

/**
 * Order payment confirmed: lock the payments row, and only an initiated
 * row that belongs to THIS order flips to held_escrow and advances the
 * order — one transaction. An already held/released row just re-advances
 * a still-pending order (idempotent retry); a failed/refunded/mismatched
 * row advances nothing. (Replaces the unlocked two-update version, which
 * advanced the order even when its status-gated payment update hit no row.)
 */
export async function claimOrderPaymentPg(paymentId: string, orderId: string): Promise<"done" | "already" | "failed"> {
  return getDb().transaction(async (tx) => {
    const rows = await tx.select().from(payments).where(eq(payments.id, paymentId)).for("update");
    const pay = rows[0];
    if (!pay || pay.orderId !== orderId) return "failed";
    if (pay.status !== "initiated" && pay.status !== "held_escrow" && pay.status !== "released") return "failed";
    const first = pay.status === "initiated";
    if (first) {
      await tx.update(payments).set({ status: "held_escrow" }).where(eq(payments.id, pay.id));
    }
    await tx
      .update(orders)
      .set({ status: "pending_seller_acceptance" })
      .where(and(eq(orders.id, orderId), eq(orders.status, "pending_payment")));
    return first ? "done" : "already";
  });
}

export async function markPaymentFailedPg(paymentId: string): Promise<void> {
  await getDb()
    .update(payments)
    .set({ status: "failed" })
    .where(and(eq(payments.id, paymentId), eq(payments.status, "initiated")));
}

export async function markPaymentExecutedPg(paymentId: string, raw: Record<string, unknown>): Promise<void> {
  await getDb()
    .update(payments)
    .set({ rawResponse: raw })
    .where(and(eq(payments.id, paymentId), eq(payments.status, "initiated")));
}

/** Deposit bonus grant (best effort, idempotent via unique payment_id). */
export async function grantDepositBonusPg(input: {
  userId: string;
  paymentId: string;
  amount: number;
  provider: string;
}): Promise<number> {
  try {
    return await getDb().transaction(async (tx) => {
      // Trust the payments row, not the caller: the bonus exists only for a
      // released top-up, for its payer, on its credited BDT amount.
      const payRows = await tx.select().from(payments).where(eq(payments.id, input.paymentId)).for("update");
      const pay = payRows[0];
      if (!pay || pay.status !== "released" || pay.payerId !== input.userId || !pay.creditAmountBdt) return 0;
      const topupAmount = Number(pay.creditAmountBdt);
      if (!Number.isFinite(topupAmount) || topupAmount <= 0) return 0;
      const settingRows = await tx
        .select({ key: siteSettings.key, value: siteSettings.value })
        .from(siteSettings)
        .where(inArray(siteSettings.key, [...BONUS_SETTING_KEYS]));
      const settings = resolveBonusSettings(settingRows);
      const bonus = computeBonus(topupAmount, settings);
      if (bonus <= 0) return 0;
      // The payments row lock above serialises grants for this top-up, so
      // this check (plus the unique payment_id) makes a replay a no-op.
      const existing = await tx.select({ id: walletBonuses.id }).from(walletBonuses)
        .where(eq(walletBonuses.paymentId, input.paymentId)).limit(1);
      if (existing[0]) return 0;

      const inserted = await tx
        .insert(walletBonuses)
        .values({
          userId: input.userId,
          paymentId: input.paymentId,
          topupAmount: String(topupAmount),
          bonusAmount: String(bonus),
          remaining: String(bonus),
          status: "pending",
          provider: pay.provider,
        })
        .onConflictDoNothing()
        .returning({ id: walletBonuses.id });
      if (inserted.length === 0) return 0; // already granted for this payment

      await creditWithFallbackTx(tx, {
        userId: input.userId,
        delta: bonus,
        type: "bonus",
        fallbackType: "admin_adjustment",
        notes: `Deposit bonus (${settings.percent}% of ৳${topupAmount})`,
      });
      await tx.update(walletBonuses).set({ status: "granted" }).where(eq(walletBonuses.id, inserted[0].id));
      return bonus;
    });
  } catch {
    return 0; // never affects the top-up itself
  }
}

/** Admin retry of a failed bonus credit. */
export async function retryFailedBonusPg(bonusId: string): Promise<{ ok: boolean; error?: string }> {
  try {
    return await getDb().transaction(async (tx) => {
      const rows = await tx.select().from(walletBonuses).where(eq(walletBonuses.id, bonusId)).for("update");
      const row = rows[0];
      if (!row) return { ok: false, error: "Not found" };
      if (row.status !== "failed") return { ok: false, error: "Only a failed bonus can be retried." };
      await tx
        .update(walletBonuses)
        .set({ status: "pending", remaining: row.bonusAmount })
        .where(eq(walletBonuses.id, bonusId));
      await creditWithFallbackTx(tx, {
        userId: row.userId,
        delta: Number(row.bonusAmount),
        type: "bonus",
        fallbackType: "admin_adjustment",
        notes: "Deposit bonus (admin retry)",
      });
      await tx.update(walletBonuses).set({ status: "granted" }).where(eq(walletBonuses.id, bonusId));
      return { ok: true };
    });
  } catch {
    return { ok: false, error: "The wallet could not be credited." };
  }
}

/** Admin clawback of the unspent bonus part. */
export async function clawBackBonusPg(bonusId: string): Promise<{ ok: boolean; clawed?: number; error?: string }> {
  try {
    return await getDb().transaction(async (tx) => {
      const rows = await tx.select().from(walletBonuses).where(eq(walletBonuses.id, bonusId)).for("update");
      const row = rows[0];
      if (!row) return { ok: false, error: "Not found" };
      if (row.status !== "granted") return { ok: false, error: "Only a granted bonus can be clawed back." };
      const profileRows = await tx
        .select({ walletBalance: profiles.walletBalance })
        .from(profiles)
        .where(eq(profiles.id, row.userId))
        .for("update");
      const take = clawbackAmount(Number(row.remaining), Number(profileRows[0]?.walletBalance ?? 0));
      await tx
        .update(walletBonuses)
        .set({ status: "clawed_back", remaining: "0", clawedBackAt: new Date(), clawedBackAmount: String(take) })
        .where(eq(walletBonuses.id, bonusId));
      if (take > 0) {
        // Note prefix tells the wallet_bonus_track trigger not to spend
        // other bonuses on this debit.
        await adjustWalletTx(tx, {
          userId: row.userId,
          delta: -take,
          type: "admin_adjustment",
          notes: `${BONUS_CLAWBACK_NOTE_PREFIX} Deposit refunded - unspent bonus taken back`,
        });
      }
      return { ok: true, clawed: take };
    });
  } catch (err) {
    if (err instanceof MoneyError) return { ok: false, error: "Could not debit the wallet. Nothing was changed." };
    return { ok: false, error: "Could not debit the wallet. Nothing was changed." };
  }
}

/** Unspent (non-withdrawable) bonus sum; 0 on any failure, as today. */
export async function lockedBonusPg(userId: string): Promise<number> {
  try {
    const res = await getDb().execute(sql`
      select coalesce(sum(remaining), 0) as locked from wallet_bonuses
      where user_id = ${userId} and status = 'granted'`);
    return Number((res.rows[0] as { locked: unknown })?.locked ?? 0);
  } catch {
    return 0;
  }
}
