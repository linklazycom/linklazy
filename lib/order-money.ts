import { commissionRateForCumulativeUsd } from "@/lib/commission";

/**
 * The ONLY place that moves escrowed order money — now a thin, pg-free
 * delegation to lib/db/money/orders.ts (Batch C). The escrow move runs
 * in a PG transaction under the order row lock, re-reading price and
 * parties from the DB row; the caller's copy is used only for its id
 * and the paid/exchange shortcut. Order routes should prefer the
 * whole-flow transactions there (acceptOrderPg / rejectOrderPg /
 * resolveDisputePg / adminOrderActionPg) so the status claim and the
 * money land together; these standalone moves remain for callers that
 * already claimed the status.
 *
 * The first parameter is the retired Supabase service client, kept
 * (ignored) so not-yet-converted callers in other batches still
 * compile; drop it when they move. With DB_WRITES off nothing moves —
 * falling back to Supabase would split money across two databases.
 */

export interface MoneyOrder {
  id: string;
  order_type: string;
  price_amount: number | null;
  buyer_id: string;
  seller_id: string;
  site_id: string;
}

export type MoneyResult = { ok: true; manualProviderRefund?: boolean } | { ok: false; error: string };

/**
 * Pure commission maths (no database): the tier is picked from the seller's
 * month-to-date total in USD INCLUDING this order. All stored amounts are BDT,
 * so they are converted with the live rate before the USD thresholds apply.
 * lib/db/money/orders.ts applies the same maths inside its transaction.
 */
export function computeCommission(priorMonthTotalBdt: number, orderAmountBdt: number, bdtPerUsd: number) {
  const cumulativeBdt = priorMonthTotalBdt + orderAmountBdt;
  const rate = commissionRateForCumulativeUsd(cumulativeBdt / bdtPerUsd);
  const commissionAmount = Math.round((orderAmountBdt * rate) / 100);
  return { rate, commissionAmount, sellerEarning: orderAmountBdt - commissionAmount };
}

/** Client-safe message: MoneyError text is written for callers, raw DB errors are not. */
async function safeError(err: unknown): Promise<string> {
  const { MoneyError } = await import("@/lib/db/money/wallet");
  return err instanceof MoneyError ? err.message : "The money step failed. Please try again.";
}

/** Pays the seller (price minus tiered commission) out of the held escrow. */
export async function releaseOrderToSeller(
  _service: unknown,
  order: MoneyOrder,
  noteSuffix = ""
): Promise<MoneyResult> {
  if (order.order_type !== "paid" || !order.price_amount) return { ok: true };
  if (!process.env.DATABASE_URL) return { ok: false, error: "Order payments are temporarily unavailable." };
  const { releaseOrderToSellerPg } = await import("@/lib/db/money/orders");
  try {
    await releaseOrderToSellerPg(order.id, noteSuffix);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: await safeError(err) };
  }
}

/**
 * Gives the buyer's escrowed money back.
 *  - wallet payments: credited back to the buyer's wallet in the transaction
 *  - bKash / PayPal payments: marked "refunded" only; the money must be returned
 *    through the provider by an admin (manualProviderRefund = true)
 * Nothing held = success with no move, so a retry cannot refund twice.
 */
export async function refundOrderToBuyer(
  _service: unknown,
  order: MoneyOrder,
  reason: string
): Promise<MoneyResult> {
  if (order.order_type !== "paid" || !order.price_amount) return { ok: true };
  if (!process.env.DATABASE_URL) return { ok: false, error: "Order payments are temporarily unavailable." };
  const { refundOrderToBuyerPg } = await import("@/lib/db/money/orders");
  try {
    const { manualProviderRefund } = await refundOrderToBuyerPg(order.id, reason);
    return { ok: true, manualProviderRefund };
  } catch (err) {
    return { ok: false, error: await safeError(err) };
  }
}
