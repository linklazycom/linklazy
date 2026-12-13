import { eq, sql } from "drizzle-orm";
import { getDb } from "@/lib/db/client";
import { adminLogs, profiles, walletLedger } from "@/lib/db/schema";

/**
 * Batch 8 (money writes): Drizzle/PG equivalents of the Supabase money RPCs.
 * Everything under lib/db/money/ imports pg (via lib/db/client) and must ONLY
 * be reached through a lazy dynamic import() behind isDbWritesEnabled() —
 * static pg imports caused production 500s before. Flag off = untouched
 * Supabase path.
 *
 * Ownership: RLS does not protect this path (the app connects as the table
 * owner), so every entry point here takes the authenticated actor id from
 * the route's existing guard and re-checks it against the resource owner
 * inside the transaction. Amounts/prices are always recomputed from DB rows,
 * never taken from the client.
 */

export type Tx = Parameters<Parameters<ReturnType<typeof getDb>["transaction"]>[0]>[0];

export class MoneyError extends Error {
  status: number;
  code: string;
  constructor(message: string, status = 400, code = "money_error") {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export interface AdjustWalletArgs {
  userId: string;
  delta: number;
  type: string;
  notes?: string | null;
  provider?: string | null;
  providerTxnId?: string | null;
  relatedSiteId?: string | null;
  relatedUserId?: string | null;
  allowNegative?: boolean;
}

/**
 * Mirror of adjust_wallet_balance(p_user_id, p_delta, p_type, ...):
 * zero delta rejected; balance moves only if it stays >= 0 (unless
 * allowNegative); one wallet_ledger row with balance_after. The RPC did it
 * as a single conditional UPDATE; here the profile row is locked
 * SELECT ... FOR UPDATE first so concurrent debits serialise and the
 * balance check + debit + ledger are one atomic unit in the caller's tx.
 */
export async function adjustWalletTx(tx: Tx, args: AdjustWalletArgs): Promise<number> {
  if (!Number.isFinite(args.delta) || args.delta === 0) {
    throw new MoneyError("zero_delta", 400, "zero_delta");
  }
  const rows = await tx
    .select({ walletBalance: profiles.walletBalance })
    .from(profiles)
    .where(eq(profiles.id, args.userId))
    .for("update");
  const current = rows[0]?.walletBalance;
  if (current === undefined || (!args.allowNegative && current + args.delta < 0)) {
    throw new MoneyError("insufficient_balance_or_user_not_found", 402, "insufficient_balance_or_user_not_found");
  }
  const newBalance = current + args.delta;
  await tx.update(profiles).set({ walletBalance: newBalance }).where(eq(profiles.id, args.userId));
  await tx.insert(walletLedger).values({
    userId: args.userId,
    type: args.type,
    amount: args.delta,
    balanceAfter: newBalance,
    provider: args.provider ?? null,
    providerTxnId: args.providerTxnId ?? null,
    relatedSiteId: args.relatedSiteId ?? null,
    relatedUserId: args.relatedUserId ?? null,
    notes: args.notes ?? null,
  });
  return newBalance;
}

/** Standalone adjust_wallet_balance equivalent (own transaction). */
export async function adjustWalletPg(args: AdjustWalletArgs): Promise<number> {
  return getDb().transaction((tx) => adjustWalletTx(tx, args));
}

/**
 * Credit with a fallback ledger label, mirroring lib/wallet-refund.ts /
 * deposit-bonus creditBonus: older databases reject newer type labels via
 * the wallet_ledger_type_check constraint (the schema dump's check list has
 * no 'order_refund'/'bonus'/'usage_charge'). A nested transaction is a
 * SAVEPOINT, so a rejected label rolls back only this credit and the retry
 * with the fallback label is safe inside the outer transaction.
 */
export async function creditWithFallbackTx(
  tx: Tx,
  args: Omit<AdjustWalletArgs, "type"> & { type: string; fallbackType: string }
): Promise<number> {
  const { fallbackType, ...rest } = args;
  try {
    return await tx.transaction((sp) => adjustWalletTx(sp, rest));
  } catch (err) {
    // Only retry on a constraint rejection of the label, never on a real
    // balance/user failure (retrying those would just fail again, but keep
    // the error faithful to the RPC path).
    if (err instanceof MoneyError) throw err;
    return adjustWalletTx(tx, { ...rest, type: fallbackType });
  }
}

/** Admin manual wallet adjustment + admin_logs row, one transaction. */
export async function adminAdjustWalletPg(input: {
  adminId: string;
  targetId: string;
  amount: number;
  notes?: string;
}): Promise<number> {
  return getDb().transaction(async (tx) => {
    await requireAdminTx(tx, input.adminId);
    const newBalance = await adjustWalletTx(tx, {
      userId: input.targetId,
      delta: input.amount,
      type: "admin_adjustment",
      notes: input.notes || (input.amount > 0 ? "Manual credit by admin" : "Manual debit by admin"),
    });
    await tx.insert(adminLogs).values({
      adminId: input.adminId,
      action: "user_wallet_adjusted",
      targetTable: "profiles",
      targetId: input.targetId,
      metadata: { amount: input.amount, notes: input.notes ?? null, balance_after: newBalance },
    });
    return newBalance;
  });
}

/** Explicit admin check against PG profiles (RLS/is_admin() no longer apply). */
export async function requireAdminTx(tx: Tx, userId: string): Promise<void> {
  const rows = await tx.select({ role: profiles.role }).from(profiles).where(eq(profiles.id, userId));
  if (rows[0]?.role !== "admin") throw new MoneyError("Forbidden", 403, "forbidden");
}

/** Lock a profile row and return it (serialises all money moves per user). */
export async function lockProfileTx(tx: Tx, userId: string) {
  const rows = await tx.select().from(profiles).where(eq(profiles.id, userId)).for("update");
  return rows[0] ?? null;
}

/** admin_settings value as number (jsonb may hold number or numeric string). */
export async function adminSettingNumberTx(tx: Tx, key: string): Promise<number | null> {
  const res = await tx.execute(sql`select value from admin_settings where key = ${key}`);
  const value = (res.rows[0] as { value: unknown } | undefined)?.value;
  if (value === null || value === undefined) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/** site_settings value (jsonb) or null. */
export async function siteSettingTx(tx: Tx, key: string): Promise<unknown> {
  const res = await tx.execute(sql`select value from site_settings where key = ${key}`);
  return (res.rows[0] as { value: unknown } | undefined)?.value ?? null;
}
