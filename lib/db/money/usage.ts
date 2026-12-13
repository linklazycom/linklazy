import { and, eq, gte, inArray, sql } from "drizzle-orm";
import { getDb } from "@/lib/db/client";
import { usageCharges } from "@/lib/db/schema";
import { MoneyError, creditWithFallbackTx } from "./wallet";

/**
 * Pay-per-use wallet charges on PG: mirror of usage_charge_debit /
 * usage_charge_refund (schema-dump.sql, SQL 042). Idempotency key
 * (user_id, idempotency_key) + per-user-per-action advisory xact lock make
 * the free-quota count and duplicate check exact; charge row + wallet
 * debit commit together or not at all. Return shape matches the RPC rows
 * lib/usage/charge.ts already consumes.
 */

export interface UsageDebitRow {
  r_ok: boolean;
  r_code: string | null;
  r_message: string | null;
  r_charge_id: string | null;
  r_charged: number;
  r_is_free: boolean;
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
    !userId || amount === null || amount < 0 || amount > 1_000_000 ||
    freePerDay === null || freePerDay < 0 ||
    !/^[a-z0-9_]{2,60}$/.test(action ?? "") ||
    !key || key.length < 8 || key.length > 100
  ) {
    return { r_ok: false, r_code: "invalid", r_message: "Invalid request.", r_charge_id: null, r_charged: 0, r_is_free: false };
  }

  try {
    return await getDb().transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`${userId}:${action}`}, 0))`);

      const dup = await tx
        .select({ id: usageCharges.id })
        .from(usageCharges)
        .where(and(eq(usageCharges.userId, userId), eq(usageCharges.idempotencyKey, key)));
      if (dup[0]) {
        return { r_ok: false, r_code: "duplicate", r_message: "This request was already processed.", r_charge_id: dup[0].id, r_charged: 0, r_is_free: false };
      }

      const dayStart = new Date();
      dayStart.setUTCHours(0, 0, 0, 0);
      const usedRows = await tx
        .select({ id: usageCharges.id })
        .from(usageCharges)
        .where(
          and(
            eq(usageCharges.userId, userId),
            eq(usageCharges.action, action),
            inArray(usageCharges.status, ["charged", "free"]),
            gte(usageCharges.createdAt, dayStart)
          )
        );

      if (amount === 0 || usedRows.length < freePerDay) {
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
    if (err instanceof MoneyError && /insufficient|balance/.test(err.message)) {
      return { r_ok: false, r_code: "insufficient", r_message: "Not enough wallet balance.", r_charge_id: null, r_charged: 0, r_is_free: false };
    }
    const message = err instanceof Error ? err.message : "unknown";
    return { r_ok: false, r_code: "failed", r_message: `Charge failed: ${message}`.slice(0, 200), r_charge_id: null, r_charged: 0, r_is_free: false };
  }
}

export interface UsageRefundRow {
  r_ok: boolean;
  r_message: string | null;
  r_refunded: number;
}

export async function usageChargeRefundPg(chargeId: string, reason: string): Promise<UsageRefundRow> {
  try {
    return await getDb().transaction(async (tx) => {
      const rows = await tx.select().from(usageCharges).where(eq(usageCharges.id, chargeId)).for("update");
      const charge = rows[0];
      if (!charge) return { r_ok: false, r_message: "Charge not found.", r_refunded: 0 };
      if (charge.status === "refunded" || charge.status === "void") {
        return { r_ok: true, r_message: null, r_refunded: 0 };
      }
      if (charge.status === "free") {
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
    });
  } catch {
    return { r_ok: false, r_message: "Could not refund.", r_refunded: 0 };
  }
}
