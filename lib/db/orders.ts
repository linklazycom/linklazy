import { and, eq, inArray } from "drizzle-orm";
import { getDb } from "@/lib/db/client";
import {
  couponRedemptions,
  coupons,
  disputes,
  messages,
  orders,
  reviews,
  siteLinkSlots,
  siteSettings,
  sites,
} from "@/lib/db/schema";
import { MoneyError, type Tx } from "@/lib/db/money/wallet";
import { maskDomain } from "@/lib/db/queries/public";

/**
 * Order writes (non-escrow) on AdminBolt PostgreSQL — Batch C part 1.
 * Escrow moves live in lib/db/money/orders.ts; this module covers order
 * creation, seller accept/deliver, dispute opening, order chat and
 * reviews.
 *
 * There is no RLS in front of these queries, so every entry point takes
 * the authenticated actor id from the route's getGuardUser() and
 * re-checks it against the locked row inside the transaction:
 *   - creation: buyer is the session user; price/seller come from the
 *     locked site row, never the client; a slot must belong to that
 *     site and an exchange site must be the buyer's own.
 *   - seller actions: seller_id = actor. Buyer/party actions:
 *     buyer_id / seller_id = actor. No admin exception — admins use
 *     the admin panel / dispute resolution, exactly as the old routes.
 *   - a row the actor may not touch is "Not found", so existence of
 *     other people's orders is never revealed.
 *
 * Status transitions happen under SELECT ... FOR UPDATE on the order
 * row, so a double click / retry sees the new status and is refused
 * instead of applying twice. Seller names are never selected
 * ("Verified Seller" elsewhere); a site's real domain is returned
 * only for an order the buyer is now a party to, masked otherwise.
 *
 * Errors: MoneyError messages here are written for the client; routes
 * must turn anything else into a generic 500.
 *
 * Like lib/db/money/*, reach this only via a lazy dynamic import()
 * (static pg imports caused 500s before).
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function requireUuid(id: string): void {
  if (!UUID_RE.test(id)) throw new MoneyError("Not found", 404, "not_found");
}

type OrderRow = typeof orders.$inferSelect;

async function lockOrderTx(tx: Tx, orderId: string): Promise<OrderRow | null> {
  const rows = await tx.select().from(orders).where(eq(orders.id, orderId)).for("update");
  return rows[0] ?? null;
}

export interface CreateOrderPgInput {
  buyerId: string;
  siteId: string;
  slotId?: string;
  buyerSiteId?: string;
  orderType: "exchange" | "paid";
  targetUrl: string;
  anchorText: string;
  notes?: string;
  couponCode?: string;
}

/**
 * Single order (paid = pending_payment, exchange =
 * pending_seller_acceptance). Site and coupon rows are locked FOR
 * UPDATE in the same transaction as the insert, so the price charged
 * is the price at insert time and a coupon's redemption cap cannot be
 * raced past by two buyers at once (the Supabase path read-then-wrote
 * the count after the order). Coupon maths mirror lib/coupons.ts
 * checkCoupon exactly; it is re-done here only because that helper
 * cannot hold the row lock — keep the two in step.
 */
export async function createOrderPg(input: CreateOrderPgInput): Promise<{ id: string }> {
  requireUuid(input.siteId);
  return getDb().transaction(async (tx) => {
    const siteRows = await tx
      .select({
        id: sites.id,
        ownerId: sites.ownerId,
        status: sites.status,
        priceAmount: sites.priceAmount,
        turnaroundHours: sites.turnaroundHours,
        acceptsExchange: sites.acceptsExchange,
        acceptsPaid: sites.acceptsPaid,
      })
      .from(sites)
      .where(eq(sites.id, input.siteId))
      .for("update");
    const site = siteRows[0];
    if (!site || site.status !== "approved") throw new MoneyError("Site not available", 404, "not_found");
    if (site.ownerId === input.buyerId) {
      throw new MoneyError("You can't order a link from your own site", 400, "own_site");
    }
    if (input.orderType === "exchange" && !site.acceptsExchange) {
      throw new MoneyError("This site doesn't accept exchanges", 400, "no_exchange");
    }
    if (input.orderType === "paid" && !site.acceptsPaid) {
      throw new MoneyError("This site doesn't accept paid orders", 400, "no_paid");
    }
    if (input.orderType === "paid" && site.priceAmount === null) {
      // The old route inserted a priceless pending_payment order that
      // could never be paid; refuse it up front instead.
      throw new MoneyError("This site has no price set", 400, "no_price");
    }
    if (input.orderType === "exchange" && !input.buyerSiteId) {
      throw new MoneyError("List your own site to propose an exchange", 400, "no_buyer_site");
    }

    if (input.slotId) {
      requireUuid(input.slotId);
      const slot = await tx
        .select({ id: siteLinkSlots.id })
        .from(siteLinkSlots)
        .where(and(eq(siteLinkSlots.id, input.slotId), eq(siteLinkSlots.siteId, site.id)));
      if (!slot.length) throw new MoneyError("That link slot doesn't belong to this site", 400, "bad_slot");
    }
    if (input.orderType === "exchange" && input.buyerSiteId) {
      requireUuid(input.buyerSiteId);
      const own = await tx
        .select({ id: sites.id })
        .from(sites)
        .where(and(eq(sites.id, input.buyerSiteId), eq(sites.ownerId, input.buyerId)));
      if (!own.length) throw new MoneyError("The site you offered in exchange isn't yours", 400, "bad_buyer_site");
    }

    // Commission stays null until accept/release (tiered — lib/commission.ts).
    let finalPrice = input.orderType === "paid" ? site.priceAmount : null;
    let appliedCoupon: { id: string; redemptionCount: number; discountAmount: number } | null = null;

    if (input.orderType === "paid" && input.couponCode && finalPrice != null) {
      const couponRows = await tx
        .select()
        .from(coupons)
        .where(eq(coupons.code, input.couponCode.trim().toUpperCase()))
        .for("update");
      const coupon = couponRows[0];
      if (!coupon || !coupon.active) throw new MoneyError("Invalid or inactive coupon code.", 400, "bad_coupon");
      if (coupon.expiresAt && coupon.expiresAt < new Date()) {
        throw new MoneyError("This coupon has expired.", 400, "bad_coupon");
      }
      if (coupon.maxRedemptions !== null && coupon.redemptionCount >= coupon.maxRedemptions) {
        throw new MoneyError("This coupon has reached its usage limit.", 400, "bad_coupon");
      }
      const value = Number(coupon.discountValue);
      const discountAmount =
        coupon.discountType === "percent"
          ? Math.round(finalPrice * (value / 100))
          : Math.min(finalPrice, Math.round(value));
      finalPrice = Math.max(0, finalPrice - discountAmount);
      appliedCoupon = { id: coupon.id, redemptionCount: coupon.redemptionCount, discountAmount };
    }

    const [order] = await tx
      .insert(orders)
      .values({
        buyerId: input.buyerId,
        sellerId: site.ownerId,
        siteId: site.id,
        slotId: input.slotId ?? null,
        buyerSiteId: input.orderType === "exchange" ? (input.buyerSiteId ?? null) : null,
        orderType: input.orderType,
        status: input.orderType === "paid" ? "pending_payment" : "pending_seller_acceptance",
        targetUrl: input.targetUrl,
        anchorText: input.anchorText,
        notes: input.notes ?? null,
        priceAmount: finalPrice,
        deadlineAt: new Date(Date.now() + (site.turnaroundHours ?? 48) * 3600 * 1000),
      })
      .returning({ id: orders.id });

    if (appliedCoupon) {
      await tx
        .update(coupons)
        .set({ redemptionCount: appliedCoupon.redemptionCount + 1 })
        .where(eq(coupons.id, appliedCoupon.id));
      // Bookkeeping for the admin "revenue given up" figure, in a
      // savepoint so it can never undo the order: the Drizzle schema
      // has coupon_redemptions.context (not null) and no order_id,
      // while the old Supabase insert sent order_id and no context —
      // its error was swallowed, so this row may never have landed.
      try {
        await tx.transaction(async (sp) => {
          await sp.insert(couponRedemptions).values({
            couponId: appliedCoupon!.id,
            userId: input.buyerId,
            context: "order",
            discountAmount: appliedCoupon!.discountAmount,
          });
        });
      } catch {
        // Best-effort, as before — the discount and count already stand.
      }
    }

    return { id: order.id };
  });
}

/**
 * Bulk pending_payment orders (paid only; each still needs its own
 * bKash/PayPal payment). Sites are locked in id order so concurrent
 * bulk orders cannot deadlock or change a price mid-insert. Skipped
 * sites are reported masked — the buyer is not a party to them and
 * may never have unlocked them.
 */
export async function createBulkPendingOrdersPg(input: {
  buyerId: string;
  siteIds: string[];
  targetUrl: string;
  anchorText: string;
  notes?: string;
}): Promise<{ created: { id: string; domain: string }[]; skipped: { domain: string; reason: string }[] }> {
  return getDb().transaction(async (tx) => {
    const validIds = [...new Set(input.siteIds.filter((id) => UUID_RE.test(id)))];
    const siteRows = validIds.length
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
          .where(inArray(sites.id, validIds))
          .orderBy(sites.id)
          .for("update")
      : [];
    const byId = new Map(siteRows.map((s) => [s.id, s]));

    const created: { id: string; domain: string }[] = [];
    const skipped: { domain: string; reason: string }[] = [];

    for (const siteId of input.siteIds) {
      const site = byId.get(siteId);
      const masked = site ? (maskDomain(site.domain) ?? site.id) : siteId;
      if (!site || site.status !== "approved") { skipped.push({ domain: masked, reason: "Site not available" }); continue; }
      if (site.ownerId === input.buyerId) { skipped.push({ domain: masked, reason: "You own this site" }); continue; }
      if (!site.acceptsPaid || site.priceAmount === null) { skipped.push({ domain: masked, reason: "Doesn't accept paid orders" }); continue; }

      const [order] = await tx
        .insert(orders)
        .values({
          buyerId: input.buyerId,
          sellerId: site.ownerId,
          siteId: site.id,
          orderType: "paid",
          status: "pending_payment",
          targetUrl: input.targetUrl,
          anchorText: input.anchorText,
          notes: input.notes ?? null,
          priceAmount: site.priceAmount,
          deadlineAt: new Date(Date.now() + (site.turnaroundHours ?? 48) * 3600 * 1000),
        })
        .returning({ id: orders.id });
      // Party to this order now, so the real domain is theirs to see.
      created.push({ id: order.id, domain: site.domain ?? site.id });
    }
    return { created, skipped };
  });
}

/** Seller accepts a newly-placed order: pending_seller_acceptance -> in_progress. */
export async function sellerAcceptOrderPg(input: { orderId: string; sellerId: string }): Promise<void> {
  requireUuid(input.orderId);
  await getDb().transaction(async (tx) => {
    const order = await lockOrderTx(tx, input.orderId);
    if (!order || order.sellerId !== input.sellerId) throw new MoneyError("Not found", 404, "not_found");
    if (order.status !== "pending_seller_acceptance") {
      throw new MoneyError("This order isn't awaiting your response", 400, "bad_status");
    }
    await tx.update(orders).set({ status: "in_progress" }).where(eq(orders.id, order.id));
  });
}

/** Seller delivery. Only once accepted ("awaiting_seller_site" = pre-gate orders). */
export async function deliverOrderPg(input: {
  orderId: string;
  sellerId: string;
  proofUrl: string;
  proofScreenshotUrl?: string;
}): Promise<void> {
  requireUuid(input.orderId);
  await getDb().transaction(async (tx) => {
    const order = await lockOrderTx(tx, input.orderId);
    if (!order || order.sellerId !== input.sellerId) throw new MoneyError("Not found", 404, "not_found");
    if (!["awaiting_seller_site", "in_progress"].includes(order.status)) {
      throw new MoneyError("This order isn't ready for delivery yet.", 400, "bad_status");
    }
    const now = new Date();
    await tx
      .update(orders)
      .set({
        status: "delivered",
        proofUrl: input.proofUrl,
        proofScreenshotUrl: input.proofScreenshotUrl ?? null,
        deliveredAt: now,
        lastLinkCheckAt: now,
        lastLinkCheckOk: true,
      })
      .where(eq(orders.id, order.id));
  });
}

/** Best-effort Wayback snapshot, after delivery (seller-scoped). */
export async function setOrderArchiveUrlPg(input: {
  orderId: string;
  sellerId: string;
  archiveUrl: string;
}): Promise<void> {
  if (!UUID_RE.test(input.orderId)) return;
  await getDb()
    .update(orders)
    .set({ archiveUrl: input.archiveUrl })
    .where(and(eq(orders.id, input.orderId), eq(orders.sellerId, input.sellerId)));
}

/**
 * Either party opens a dispute. The order row lock serialises the
 * "already open?" check with the insert + status flip, so two
 * requests cannot open two disputes (the Supabase path checked and
 * inserted in separate calls).
 */
export async function openDisputePg(input: { orderId: string; userId: string; reason: string }): Promise<void> {
  requireUuid(input.orderId);
  await getDb().transaction(async (tx) => {
    const order = await lockOrderTx(tx, input.orderId);
    if (!order || (order.buyerId !== input.userId && order.sellerId !== input.userId)) {
      throw new MoneyError("Not found", 404, "not_found");
    }
    if (["accepted", "cancelled", "refunded"].includes(order.status)) {
      throw new MoneyError("This order is already closed and can't be disputed", 400, "bad_status");
    }
    const existing = await tx
      .select({ id: disputes.id })
      .from(disputes)
      .where(and(eq(disputes.orderId, order.id), inArray(disputes.status, ["open", "under_review"])))
      .limit(1);
    if (existing.length) throw new MoneyError("A dispute is already open for this order.", 409, "already_open");

    await tx.insert(disputes).values({ orderId: order.id, raisedBy: input.userId, reason: input.reason });
    await tx.update(orders).set({ status: "disputed" }).where(eq(orders.id, order.id));
  });
}

/** Order chat message: parties only, platform chat switch honoured. */
export async function postOrderMessagePg(input: {
  orderId: string;
  userId: string;
  body: string;
  wasFiltered: boolean;
  originalBody: string | null;
}): Promise<{ id: string; sender_id: string; body: string; was_filtered: boolean; created_at: string }> {
  requireUuid(input.orderId);
  return getDb().transaction(async (tx) => {
    const setting = await tx
      .select({ value: siteSettings.value })
      .from(siteSettings)
      .where(eq(siteSettings.key, "order_chat_enabled"));
    if (setting[0]?.value === "off") {
      throw new MoneyError(
        "Messaging is temporarily paused platform-wide. Please try again later.",
        403,
        "chat_off"
      );
    }
    const rows = await tx
      .select({ buyerId: orders.buyerId, sellerId: orders.sellerId })
      .from(orders)
      .where(eq(orders.id, input.orderId));
    const order = rows[0];
    if (!order || (order.buyerId !== input.userId && order.sellerId !== input.userId)) {
      throw new MoneyError("Not found", 404, "not_found");
    }
    const [message] = await tx
      .insert(messages)
      .values({
        orderId: input.orderId,
        senderId: input.userId,
        body: input.body,
        wasFiltered: input.wasFiltered,
        originalBody: input.originalBody,
      })
      .returning({
        id: messages.id,
        senderId: messages.senderId,
        body: messages.body,
        wasFiltered: messages.wasFiltered,
        createdAt: messages.createdAt,
      });
    // Snake_case allowlist, the shape the chat client already consumed.
    // original_body is never returned.
    return {
      id: message.id,
      sender_id: message.senderId,
      body: message.body,
      was_filtered: message.wasFiltered,
      created_at: message.createdAt.toISOString(),
    };
  });
}

/**
 * Review a completed order. Checked under the order lock, so the
 * (order_id, reviewer_id) unique constraint is a backstop, not the
 * error path. The reviewee is derived from the order, never sent.
 */
export async function reviewOrderPg(input: {
  orderId: string;
  userId: string;
  rating: number;
  comment?: string;
}): Promise<void> {
  requireUuid(input.orderId);
  await getDb().transaction(async (tx) => {
    const order = await lockOrderTx(tx, input.orderId);
    if (!order || (order.buyerId !== input.userId && order.sellerId !== input.userId)) {
      throw new MoneyError("Not found", 404, "not_found");
    }
    if (order.status !== "accepted") {
      throw new MoneyError("You can only review completed orders", 400, "bad_status");
    }
    const existing = await tx
      .select({ id: reviews.id })
      .from(reviews)
      .where(and(eq(reviews.orderId, order.id), eq(reviews.reviewerId, input.userId)))
      .limit(1);
    if (existing.length) throw new MoneyError("You've already reviewed this order", 400, "already_reviewed");

    await tx.insert(reviews).values({
      orderId: order.id,
      reviewerId: input.userId,
      revieweeId: order.buyerId === input.userId ? order.sellerId : order.buyerId,
      rating: input.rating,
      comment: input.comment ?? null,
    });
  });
}
