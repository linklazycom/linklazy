import { and, eq, gte, inArray, ne, sql } from "drizzle-orm";
import { getDb } from "@/lib/db/client";
import { adminLogs, disputes, notifications, orders, payments, profiles, sites } from "@/lib/db/schema";
import { MAX_BULK_ORDER_SITES } from "@/lib/order-limits";
import { commissionRateForCumulativeUsd, startOfCurrentMonthISO } from "@/lib/commission";
import { REFUND_FALLBACK_LEDGER_TYPE, REFUND_LEDGER_TYPE } from "@/lib/ledger-types";
import { maskDomain } from "@/lib/db/queries/public";
import {
  MoneyError,
  adjustWalletTx,
  adminSettingNumberTx,
  creditWithFallbackTx,
  lockProfileTx,
  requireAdminTx,
  siteSettingTx,
  type Tx,
} from "./wallet";

/**
 * Order money on PG. Mirrors place_bulk_order_with_wallet (schema-dump.sql)
 * and lib/order-money.ts (escrow release/refund), but each whole flow —
 * status claim + escrow move + wallet credit/debit + ledger — is ONE
 * transaction, where the Supabase path needed claim-then-undo choreography.
 * Trigger side-effects (notify_order_status_change,
 * credit_referral_on_order_complete, seller-stats recompute, updated_at)
 * are NOT duplicated here: the runbook keeps triggers in the PG restore,
 * so they fire from these writes exactly as on Supabase.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Malformed ids are "not found", never a uuid-column query error. */
function requireUuid(id: string): void {
  if (!UUID_RE.test(id)) throw new MoneyError("Not found", 404, "not_found");
}

export interface BulkOrderResult {
  ok: boolean;
  error: string | null;
  createdOrderIds: string[];
  skipped: { domain: string; reason: string }[];
  newBalance: number;
  created: { id: string; domain: string }[];
}

/** Mirror of place_bulk_order_with_wallet. Buyer row locked FOR UPDATE. */
export async function placeBulkOrderWithWalletPg(input: {
  buyerId: string;
  siteIds: string[];
  targetUrl: string;
  anchorText: string;
  notes?: string | null;
  /** Auto-order budget, rechecked against locked prices in this tx. */
  maxBudget?: number | null;
}): Promise<BulkOrderResult> {
  return getDb().transaction(async (tx) => {
    const buyer = await lockProfileTx(tx, input.buyerId);
    if (!buyer) {
      return { ok: false, error: "Buyer profile not found.", createdOrderIds: [], skipped: [], newBalance: 0, created: [] };
    }
    const balance = buyer.walletBalance;
    // RPC: coalesce(value::numeric, 17.5) from admin_settings; missing row
    // leaves the variable null in plpgsql — in practice the row exists.
    // Default to 17.5 so a missing row can't write a null commission.
    const commissionRate = (await adminSettingNumberTx(tx, "commission_rate_default")) ?? 17.5;

    const validSiteIds = input.siteIds.filter((id) => UUID_RE.test(id));
    const siteRows = validSiteIds.length
      ? await tx
          .select({
            id: sites.id,
            ownerId: sites.ownerId,
            status: sites.status,
            priceAmount: sites.priceAmount,
            turnaroundHours: sites.turnaroundHours,
            acceptsPaid: sites.acceptsPaid,
            domain: sites.domain,
          })
          .from(sites)
          .where(inArray(sites.id, validSiteIds))
          // Locked in id order: price/status cannot change mid-charge
          // and concurrent bulk orders cannot deadlock each other.
          .orderBy(sites.id)
          .for("update")
      : [];
    // RPC loops `where id = any(...)` (DB order, duplicates collapsed);
    // keep the caller's order and de-dupe so skipped/created are stable.
    if (new Set(input.siteIds).size > MAX_BULK_ORDER_SITES) {
      return { ok: false, error: `Bulk orders are limited to ${MAX_BULK_ORDER_SITES} sites.`, createdOrderIds: [], skipped: [], newBalance: balance, created: [] };
    }
    const byId = new Map(siteRows.map((s) => [s.id, s]));
    const ordered = [...new Set(input.siteIds)].map((id) => byId.get(id)).filter((s) => s !== undefined);

    let total = 0;
    const created: { id: string; domain: string }[] = [];
    const skipped: { domain: string; reason: string }[] = [];

    for (const site of ordered) {
      const domain = site.domain ?? site.id;
      // Skipped sites stay masked: the buyer is not a party to them
      // and may never have unlocked them. Created orders are theirs.
      const masked = maskDomain(site.domain) ?? site.id;
      if (site.status !== "approved") { skipped.push({ domain: masked, reason: "Site not available" }); continue; }
      if (site.ownerId === input.buyerId) { skipped.push({ domain: masked, reason: "You own this site" }); continue; }
      if (!site.acceptsPaid || site.priceAmount === null) { skipped.push({ domain: masked, reason: "Doesn't accept paid orders" }); continue; }
      // Budget recheck on the LOCKED price: the auto-order pre-filter
      // used scan-time prices, which a seller may have raised since.
      if (input.maxBudget != null && total + site.priceAmount > input.maxBudget) { skipped.push({ domain: masked, reason: "Over auto-order budget" }); continue; }
      if (total + site.priceAmount > balance) { skipped.push({ domain: masked, reason: "Insufficient wallet balance" }); continue; }

      const commissionAmount = Math.round((site.priceAmount * commissionRate) / 100);
      const deadline = new Date(Date.now() + (site.turnaroundHours ?? 48) * 3600 * 1000);
      const [order] = await tx
        .insert(orders)
        .values({
          buyerId: input.buyerId,
          sellerId: site.ownerId,
          siteId: site.id,
          orderType: "paid",
          status: "pending_seller_acceptance",
          targetUrl: input.targetUrl,
          anchorText: input.anchorText,
          notes: input.notes ?? null,
          priceAmount: site.priceAmount,
          commissionAmount,
          commissionRate: String(commissionRate),
          deadlineAt: deadline,
        })
        .returning({ id: orders.id });
      await tx.insert(payments).values({
        orderId: order.id,
        payerId: input.buyerId,
        provider: "wallet",
        amount: site.priceAmount,
        currency: "BDT",
        status: "held_escrow",
      });
      // trg_notify_order_status is AFTER UPDATE only, and wallet orders
      // are INSERTed already pending_seller_acceptance — without this
      // row the seller is never told a paid order is waiting. Same tx,
      // so a rolled-back charge cannot leave a phantom notification.
      await tx.insert(notifications).values({
        userId: site.ownerId,
        type: "order",
        title: "New order",
        body: "A paid order is waiting for your acceptance.",
        link: `/dashboard/orders/${order.id}`,
      });
      created.push({ id: order.id, domain });
      total += site.priceAmount;
    }

    if (created.length === 0) {
      return { ok: false, error: "No orders could be placed.", createdOrderIds: [], skipped, newBalance: balance, created };
    }

    const newBalance = balance - total;
    await tx.update(profiles).set({ walletBalance: newBalance }).where(eq(profiles.id, input.buyerId));
    await tx.execute(sql`
      insert into wallet_ledger (user_id, type, amount, balance_after, notes)
      values (${input.buyerId}, 'bulk_order_spend', ${-total}, ${newBalance},
              ${`Wallet payment for ${created.length} backlink order(s)`})`);

    return { ok: true, error: null, createdOrderIds: created.map((c) => c.id), skipped, newBalance, created };
  });
}

type OrderRow = typeof orders.$inferSelect;

async function lockOrderTx(tx: Tx, orderId: string): Promise<OrderRow | null> {
  requireUuid(orderId);
  const rows = await tx.select().from(orders).where(eq(orders.id, orderId)).for("update");
  return rows[0] ?? null;
}

async function bdtPerUsdTx(tx: Tx): Promise<number> {
  const rate = Number((await siteSettingTx(tx, "bdt_per_usd")) ?? 125);
  return Number.isFinite(rate) && rate > 0 ? rate : 125;
}

/**
 * Escrow release (lib/order-money.ts releaseOrderToSeller): seller paid
 * price minus tiered commission (tier from seller's month-to-date accepted
 * paid total in USD incl. this order). Caller must already hold the order
 * row lock and have claimed the status in this same tx.
 */
async function releaseEscrowTx(tx: Tx, order: OrderRow, noteSuffix = ""): Promise<void> {
  if (order.orderType !== "paid" || !order.priceAmount) return;
  const held = await tx
    .select({ id: payments.id })
    .from(payments)
    .where(and(eq(payments.orderId, order.id), eq(payments.status, "held_escrow")))
    .for("update");
  if (held.length === 0) throw new MoneyError("No held payment found for this order.", 409, "no_held_payment");

  const prior = await tx
    .select({ priceAmount: orders.priceAmount })
    .from(orders)
    .where(
      and(
        eq(orders.sellerId, order.sellerId),
        eq(orders.orderType, "paid"),
        eq(orders.status, "accepted"),
        gte(orders.acceptedAt, new Date(startOfCurrentMonthISO())),
        ne(orders.id, order.id)
      )
    );
  const priorTotal = prior.reduce((sum, o) => sum + (o.priceAmount ?? 0), 0);
  const rate = commissionRateForCumulativeUsd((priorTotal + order.priceAmount) / (await bdtPerUsdTx(tx)));
  const commissionAmount = Math.round((order.priceAmount * rate) / 100);
  const sellerEarning = order.priceAmount - commissionAmount;

  await adjustWalletTx(tx, {
    userId: order.sellerId,
    delta: sellerEarning,
    type: "seller_earning",
    relatedSiteId: order.siteId,
    relatedUserId: order.buyerId,
    notes: `Order payout after ${rate}% commission${noteSuffix}`,
  });
  await tx
    .update(orders)
    .set({ commissionRate: String(rate), commissionAmount })
    .where(eq(orders.id, order.id));
  await tx
    .update(payments)
    .set({ status: "released" })
    .where(and(eq(payments.orderId, order.id), eq(payments.status, "held_escrow")));
}

/**
 * Escrow refund (lib/order-money.ts refundOrderToBuyer): wallet payments
 * credited back; provider payments only marked refunded (manual return).
 * Returns manualProviderRefund. No held payment = no-op success, as today.
 */
async function refundEscrowTx(tx: Tx, order: OrderRow, reason: string): Promise<boolean> {
  if (order.orderType !== "paid" || !order.priceAmount) return false;
  const claimed = await tx
    .update(payments)
    .set({ status: "refunded" })
    .where(and(eq(payments.orderId, order.id), eq(payments.status, "held_escrow")))
    .returning({ id: payments.id, provider: payments.provider, amount: payments.amount });
  if (claimed.length === 0) return false;
  const walletAmount = claimed
    .filter((p) => p.provider === "wallet")
    .reduce((sum, p) => sum + Number(p.amount ?? 0), 0);
  if (walletAmount > 0) {
    await creditWithFallbackTx(tx, {
      userId: order.buyerId,
      delta: walletAmount,
      type: REFUND_LEDGER_TYPE,
      fallbackType: REFUND_FALLBACK_LEDGER_TYPE,
      relatedSiteId: order.siteId,
      notes: `Refund - ${reason}`,
    });
  }
  return claimed.some((p) => p.provider !== "wallet");
}

/** Buyer accepts delivery: delivered -> accepted + escrow release, one tx. */
export async function acceptOrderPg(input: { orderId: string; buyerId: string }): Promise<void> {
  await getDb().transaction(async (tx) => {
    const order = await lockOrderTx(tx, input.orderId);
    if (!order || order.buyerId !== input.buyerId) throw new MoneyError("Not found", 404, "not_found");
    if (order.status !== "delivered") throw new MoneyError("Order isn't awaiting acceptance", 400, "bad_status");
    await tx
      .update(orders)
      .set({ status: "accepted", acceptedAt: new Date() })
      .where(eq(orders.id, order.id));
    // Throws (rolling back the status claim too) if no escrow is held —
    // same user-visible outcome as today's claim-then-undo.
    await releaseEscrowTx(tx, order);
  });
}

/** Seller rejects a pending order: cancelled + escrow refund, one tx. */
export async function rejectOrderPg(input: { orderId: string; sellerId: string; reason?: string }): Promise<void> {
  await getDb().transaction(async (tx) => {
    const order = await lockOrderTx(tx, input.orderId);
    if (!order || order.sellerId !== input.sellerId) throw new MoneyError("Not found", 404, "not_found");
    if (order.status !== "pending_seller_acceptance") {
      throw new MoneyError("This order isn't awaiting your response", 400, "bad_status");
    }
    await tx
      .update(orders)
      .set({ status: "cancelled", notes: input.reason ? `Rejected by seller: ${input.reason}` : order.notes })
      .where(eq(orders.id, order.id));
    if (order.orderType === "paid") {
      await refundEscrowTx(tx, order, "order rejected by seller before work started");
    }
  });
}

/** Admin force accept / cancel / refund / extend deadline, one tx + log. */
export async function adminOrderActionPg(input: {
  orderId: string;
  adminId: string;
  action: "cancel" | "refund" | "force_accept" | "extend_deadline";
  note?: string;
  extendHours?: number;
}): Promise<{ manualProviderRefund: boolean }> {
  return getDb().transaction(async (tx) => {
    await requireAdminTx(tx, input.adminId);
    const order = await lockOrderTx(tx, input.orderId);
    if (!order) throw new MoneyError("Order not found", 404, "not_found");
    const previousStatus = order.status;
    const terminal = ["accepted", "cancelled", "refunded"];
    if (input.action !== "extend_deadline" && terminal.includes(previousStatus)) {
      throw new MoneyError(`Order is already ${previousStatus} — nothing to override.`, 409, "terminal");
    }

    let manualProviderRefund = false;
    if (input.action === "extend_deadline") {
      const hours = input.extendHours ?? 24;
      const base = order.deadlineAt ?? new Date();
      await tx
        .update(orders)
        .set({ deadlineAt: new Date(base.getTime() + hours * 3600 * 1000) })
        .where(eq(orders.id, order.id));
    } else {
      const newStatus = input.action === "cancel" ? "cancelled" : input.action === "refund" ? "refunded" : "accepted";
      await tx
        .update(orders)
        .set(newStatus === "accepted" ? { status: newStatus, acceptedAt: new Date() } : { status: newStatus })
        .where(eq(orders.id, order.id));
      if (newStatus === "accepted") {
        await releaseEscrowTx(tx, order, " (admin force accept)");
      } else {
        manualProviderRefund = await refundEscrowTx(tx, order, `order ${newStatus} by admin`);
      }
    }

    await tx.insert(adminLogs).values({
      adminId: input.adminId,
      action: `order_${input.action}`,
      targetTable: "orders",
      targetId: order.id,
      metadata: { note: input.note, previous_status: previousStatus, manual_provider_refund_needed: manualProviderRefund },
    });
    return { manualProviderRefund };
  });
}

/** Admin dispute resolution: claim + order status + escrow + log, one tx. */
export async function resolveDisputePg(input: {
  disputeId: string;
  adminId: string;
  resolution: "resolved_buyer" | "resolved_seller";
  notes?: string;
}): Promise<{ orderId: string; manualProviderRefund: boolean }> {
  requireUuid(input.disputeId);
  return getDb().transaction(async (tx) => {
    await requireAdminTx(tx, input.adminId);
    const disputeRows = await tx.select().from(disputes).where(eq(disputes.id, input.disputeId)).for("update");
    const dispute = disputeRows[0];
    if (!dispute) throw new MoneyError("Not found", 404, "not_found");
    if (!["open", "under_review"].includes(dispute.status)) {
      throw new MoneyError("This dispute is already resolved.", 409, "already_resolved");
    }
    const order = await lockOrderTx(tx, dispute.orderId);
    if (!order) throw new MoneyError("Order not found", 404, "not_found");
    if (["accepted", "cancelled", "refunded"].includes(order.status)) {
      // Escrow already moved (or never will): resolving now could
      // refund a paid-out order. The dispute stays open for an admin
      // to close deliberately, it just cannot move money.
      throw new MoneyError(`Order is already ${order.status} — its escrow cannot be moved again.`, 409, "terminal");
    }

    await tx
      .update(disputes)
      .set({ status: input.resolution, adminId: input.adminId, resolutionNotes: input.notes ?? null, resolvedAt: new Date() })
      .where(eq(disputes.id, dispute.id));

    let manualProviderRefund = false;
    if (input.resolution === "resolved_buyer") {
      await tx.update(orders).set({ status: "refunded" }).where(eq(orders.id, order.id));
      manualProviderRefund = await refundEscrowTx(tx, order, "dispute resolved in buyer's favor");
    } else {
      await tx.update(orders).set({ status: "accepted", acceptedAt: new Date() }).where(eq(orders.id, order.id));
      await releaseEscrowTx(tx, order, " (dispute resolved in seller's favor)");
    }

    await tx.insert(adminLogs).values({
      adminId: input.adminId,
      action: `dispute_${input.resolution}`,
      targetTable: "disputes",
      targetId: dispute.id,
      metadata: { notes: input.notes, manual_provider_refund_needed: manualProviderRefund },
    });
    return { orderId: order.id, manualProviderRefund };
  });
}

/**
 * Standalone escrow moves for lib/order-money.ts delegation (any caller
 * that already claimed the status elsewhere). Re-reads the order in PG;
 * price/parties come from the DB row, not the caller's copy.
 */
export async function releaseOrderToSellerPg(orderId: string, noteSuffix = ""): Promise<void> {
  await getDb().transaction(async (tx) => {
    const order = await lockOrderTx(tx, orderId);
    if (!order) throw new MoneyError("Order not found", 404, "not_found");
    await releaseEscrowTx(tx, order, noteSuffix);
  });
}

export async function refundOrderToBuyerPg(
  orderId: string,
  reason: string
): Promise<{ manualProviderRefund: boolean }> {
  return getDb().transaction(async (tx) => {
    const order = await lockOrderTx(tx, orderId);
    if (!order) throw new MoneyError("Order not found", 404, "not_found");
    return { manualProviderRefund: await refundEscrowTx(tx, order, reason) };
  });
}

/** Provider order payment confirmed: initiated -> held_escrow + order advances. Idempotent. */
export async function finishOrderPaymentPg(paymentId: string, orderId: string): Promise<void> {
  if (!UUID_RE.test(paymentId) || !UUID_RE.test(orderId)) return;
  await getDb().transaction(async (tx) => {
    await tx
      .update(payments)
      .set({ status: "held_escrow" })
      .where(and(eq(payments.id, paymentId), eq(payments.status, "initiated"), eq(payments.orderId, orderId)));
    await tx
      .update(orders)
      .set({ status: "pending_seller_acceptance" })
      .where(and(eq(orders.id, orderId), eq(orders.status, "pending_payment")));
  });
}

/** Advance a paid order awaiting payment (idempotent retry path). */
export async function advanceOrderPg(orderId: string): Promise<void> {
  if (!UUID_RE.test(orderId)) return;
  await getDb()
    .update(orders)
    .set({ status: "pending_seller_acceptance" })
    .where(and(eq(orders.id, orderId), eq(orders.status, "pending_payment")));
}

/**
 * Insert an initiated provider payment row (top-up / order pay start),
 * idempotently: one row per (provider, provider_txn_id). A PayPal
 * retry reuses the same provider order (PayPal-Request-Id), and the
 * old plain insert then left two initiated rows for the webhook to
 * choose between. An advisory transaction lock serialises the
 * check-and-insert without needing a new unique constraint.
 */
export async function insertInitiatedPaymentPg(input: {
  orderId?: string | null;
  payerId: string;
  provider: "bkash" | "paypal" | "stripe";
  providerTxnId: string;
  amount: number;
  currency: string;
  creditAmountBdt?: number | null;
  rawResponse?: Record<string, unknown> | null;
}): Promise<void> {
  await getDb().transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtext(${`payment:${input.provider}:${input.providerTxnId}`}))`
    );
    const existing = await tx
      .select({ id: payments.id })
      .from(payments)
      .where(and(eq(payments.provider, input.provider), eq(payments.providerTxnId, input.providerTxnId)))
      .limit(1);
    if (existing.length) return;
    await tx.insert(payments).values({
      orderId: input.orderId ?? null,
      payerId: input.payerId,
      provider: input.provider,
      providerTxnId: input.providerTxnId,
      // payments.amount is integer in the schema; a USD decimal is rounded by
      // Postgres on the Supabase path too — round explicitly to match.
      amount: Math.round(input.amount),
      currency: input.currency,
      status: "initiated",
      creditAmountBdt: input.creditAmountBdt != null ? String(input.creditAmountBdt) : null,
      rawResponse: input.rawResponse ?? null,
    });
  });
}

/** Read an order's price/owner for the pay route's PG branch. */
export async function getOrderForPayPg(orderId: string, buyerId: string) {
  if (!UUID_RE.test(orderId)) return null;
  const rows = await getDb()
    .select({ id: orders.id, buyerId: orders.buyerId, orderType: orders.orderType, status: orders.status, priceAmount: orders.priceAmount })
    .from(orders)
    .where(eq(orders.id, orderId));
  const order = rows[0];
  if (!order || order.buyerId !== buyerId) return null;
  return order;
}

export async function bdtPerUsdPg(): Promise<number> {
  const res = await getDb().execute(sql`select value from site_settings where key = 'bdt_per_usd'`);
  const rate = Number((res.rows[0] as { value: unknown } | undefined)?.value ?? 125);
  return Number.isFinite(rate) && rate > 0 ? rate : 125;
}
