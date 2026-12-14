import { and, count, eq, gte, inArray, sql } from "drizzle-orm";
import { getDb } from "@/lib/db/client";
import { usageCharges } from "@/lib/db/schema";
import { MoneyError, creditWithFallbackTx, type Tx } from "./wallet";

/**
 * Pay-per-use wallet charges on AdminBolt PostgreSQL (Batch E4a: the only
 * path — there is no other-database branch or flag here or in
 * lib/usage/charge.ts). Verified line by line against the old database
 * functions in the archived 042_batch14_usage_charges.sql:
 *
 *  - Same input validation (action format, key 8-100 chars, amount
 *    0..1,000,000, free quota >= 0), plus the integer/UUID checks the old
 *    typed function arguments enforced for free.
 *  - One transaction, serialised per user+action with the same advisory
 *    xact lock, so the duplicate check and the free-quota count (status
 *    charged/free since UTC midnight on the DATABASE clock, exactly the
 *    old date_trunc expression) are exact under concurrency.
 *  - Free use (amount 0 or quota left) = one 'free' row, amount 0, no
 *    wallet movement. Paid use = 'charged' row + wallet debit + ledger
 *    row in that same transaction: an insufficient balance (or any other
 *    failure) rolls the whole thing back, so NO usage row is left behind
 *    and the idempotency key stays usable.
 *  - Ledger label fallback: 'usage_charge' / 'order_refund' first, one
 *    retry as 'admin_adjustment' when the wallet_ledger type check
 *    rejects the newer label (creditWithFallbackTx, savepoint). The old
 *    SQL retried on ANY exception; retrying a real balance failure could
 *    only fail again, so MoneyError is rethrown untouched — the outcome
 *    and the notes text are identical.
 *  - Refund locks the charge row FOR UPDATE: refunded/void is a no-op
 *    success, free becomes void (quota returned), charged credits the
 *    exact stored amount once and marks refunded, atomically. Refunding
 *    twice gives the money back once.
 *
 * Two deliberate, safer differences from the old SQL: a unique-violation
 * race on (user_id, idempotency_key) — the same key sent concurrently for
 * a DIFFERENT action, which the per-action lock cannot serialise — is
 * reported as 'duplicate' instead of a raw failure (still never charged
 * twice); and failure messages never embed the database error text.
 */

export interface UsageDebitRow {
  r_ok: boolean;
  r_code: string | null;
  r_message: string | null;
  r_charge_id: string | null;
  r_charged: number;
  r_is_free: boolean;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** UTC midnight on the database clock (the old SQL's exact expression). */
export const usageDayStartUtc = () => sql`(date_trunc('day', now() at time zone 'utc') at time zone 'utc')`;

function pgCode(err: unknown): string | undefined {
  const e = err as { code?: string; cause?: { code?: string } } | null;
  return e?.cause?.code ?? e?.code;
}

export async function usageChargeDebitPg(input: {
  userId: string;
  action: string;
  amount: number;
  key: string;
  freePerDay: number;
}): Promise<UsageDebitRow> {
  const { userId, action, amount, key, freePerDay } = input;
  if (
    !UUID_RE.test(userId ?? "") ||
    !Number.isInteger(amount) || amount < 0 || amount > 1_000_000 ||
    !Number.isInteger(freePerDay) || freePerDay < 0 ||
    !/^[a-z0-9_]{2,60}$/.test(action ?? "") ||
    typeof key !== "string" || key.length < 8 || key.length > 100
  ) {
    return { r_ok: false, r_code: "invalid", r_message: "Invalid request.", r_charge_id: null, r_charged: 0, r_is_free: false };
  }

  try {
    return await getDb().transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`${userId}:${action}`}, 0))`);

      const dup = await tx
        .select({ id: usageCharges.id })
        .from(usageCharges)
        .where(and(eq(usageCharges.userId, userId), eq(usageCharges.idempotencyKey, key)))
        .limit(1);
      if (dup[0]) {
        return { r_ok: false, r_code: "duplicate", r_message: "This request was already processed.", r_charge_id: dup[0].id, r_charged: 0, r_is_free: false };
      }

      const [used] = await tx
        .select({ n: count() })
        .from(usageCharges)
        .where(
          and(
            eq(usageCharges.userId, userId),
            eq(usageCharges.action, action),
            inArray(usageCharges.status, ["charged", "free"]),
            gte(usageCharges.createdAt, usageDayStartUtc())
          )
        );

      if (amount === 0 || (used?.n ?? 0) < freePerDay) {
        const [row] = await tx
          .insert(usageCharges)
          .values({ userId, action, amount: 0, status: "free", idempotencyKey: key })
          .returning({ id: usageCharges.id });
        return { r_ok: true, r_code: null, r_message: null, r_charge_id: row.id, r_charged: 0, r_is_free: true };
      }

      const [row] = await tx
        .insert(usageCharges)
        .values({ userId, action, amount, status: "charged", idempotencyKey: key })
        .returning({ id: usageCharges.id });
      // Throws on insufficient balance / missing profile: the transaction
      // rolls back, so the charge row above does not survive either.
      await creditWithFallbackTx(tx, {
        userId,
        delta: -amount,
        type: "usage_charge",
        fallbackType: "admin_adjustment",
        notes: `Usage: ${action} [${row.id}]`,
      });
      return { r_ok: true, r_code: null, r_message: null, r_charge_id: row.id, r_charged: amount, r_is_free: false };
    });
  } catch (err) {
    if (err instanceof MoneyError && /(insufficient|not enough|balance|funds)/i.test(err.message)) {
      return { r_ok: false, r_code: "insufficient", r_message: "Not enough wallet balance.", r_charge_id: null, r_charged: 0, r_is_free: false };
    }
    if (pgCode(err) === "23505") {
      return { r_ok: false, r_code: "duplicate", r_message: "This request was already processed.", r_charge_id: null, r_charged: 0, r_is_free: false };
    }
    // Sanitised: the raw database error (query text, parameters) never
    // reaches a caller, a log line built from r_message, or the browser.
    return { r_ok: false, r_code: "failed", r_message: "Charge failed.", r_charge_id: null, r_charged: 0, r_is_free: false };
  }
}

export interface UsageRefundRow {
  r_ok: boolean;
  r_message: string | null;
  r_refunded: number;
}

/**
 * Refund inside the caller's transaction (the admin refund writes its
 * admin_logs row in the same transaction). Throws on a real failure so
 * the caller rolls back; "not found" / already-refunded are plain rows.
 */
export async function usageChargeRefundTx(tx: Tx, chargeId: string, reason: string): Promise<UsageRefundRow> {
  if (!UUID_RE.test(chargeId ?? "")) return { r_ok: false, r_message: "Charge not found.", r_refunded: 0 };
  const rows = await tx.select().from(usageCharges).where(eq(usageCharges.id, chargeId)).for("update");
  const charge = rows[0];
  if (!charge) return { r_ok: false, r_message: "Charge not found.", r_refunded: 0 };
  if (charge.status === "refunded" || charge.status === "void") {
    return { r_ok: true, r_message: null, r_refunded: 0 };
  }
  if (charge.status === "free") {
    // Nothing was taken; "void" just gives the free use back to the quota.
    await tx
      .update(usageCharges)
      .set({ status: "void", refundedAt: new Date(), refundReason: (reason ?? "").slice(0, 200) })
      .where(eq(usageCharges.id, charge.id));
    return { r_ok: true, r_message: null, r_refunded: 0 };
  }
  await creditWithFallbackTx(tx, {
    userId: charge.userId,
    delta: charge.amount,
    type: "order_refund",
    fallbackType: "admin_adjustment",
    notes: `Refund: usage ${charge.action} [${charge.id}]`,
  });
  await tx
    .update(usageCharges)
    .set({ status: "refunded", refundedAt: new Date(), refundReason: (reason ?? "").slice(0, 200) })
    .where(eq(usageCharges.id, charge.id));
  return { r_ok: true, r_message: null, r_refunded: charge.amount };
}

export async function usageChargeRefundPg(chargeId: string, reason: string): Promise<UsageRefundRow> {
  try {
    return await getDb().transaction((tx) => usageChargeRefundTx(tx, chargeId, reason));
  } catch {
    return { r_ok: false, r_message: "Could not refund.", r_refunded: 0 };
  }
}
