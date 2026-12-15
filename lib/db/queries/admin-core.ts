import {
  and,
  asc,
  count,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  like,
  lt,
  notInArray,
  sql,
} from "drizzle-orm";
import { authUser } from "@/lib/auth/schema";
import { getDb } from "../client";
import {
  apiProviders,
  contactMessages,
  couponRedemptions,
  cronRuns,
  disputes,
  messages,
  orders,
  payments,
  profiles,
  sites,
  siteSettings,
  siteUnlocks,
  supportTicketMessages,
  supportTickets,
  tasks,
  usageCharges,
  walletLedger,
  withdrawalRequests,
} from "../schema";
import { isUuid } from "./site-detail";

/**
 * Admin core/money page reads on AdminBolt PostgreSQL (Batch D part 1):
 * overview, orders, disputes, payment health, PPV unlocks, wallet
 * reconciliation, revenue, wallet ledger, withdrawals, support, contact
 * messages, operations and launch readiness.
 *
 * There is no RLS in front of these queries, so the gate is explicit and
 * repeated here, not left to the admin layout alone: every entry point
 * re-checks the viewer's PG profiles row and refuses anyone who is not a
 * current, non-banned, non-suspended admin (the layout historically let a
 * suspended admin through; these money pages do not). Identity comes from
 * getGuardUser() in the caller; the role/ban/suspension state in that
 * object is checked too, but the PG row is the one that decides.
 *
 * Every result is built field by field from an explicit allowlist, never
 * spread from a row and never select *. In particular the support guest
 * access token, order notes/screenshots, payment raw responses and task
 * payloads/results are never selected. Real names, emails and domains do
 * appear where the original admin UI showed them — the "Verified Seller"
 * masking rule is for public pages, and nothing here is reachable from a
 * public endpoint (the one read route that uses this module re-checks the
 * admin the same way). Profile emails come from the better-auth "user"
 * table: profiles has no email column.
 *
 * Field names stay snake_case to match the rows the pages already
 * consumed. Malformed ids return null / empty instead of reaching a uuid
 * column as a query error, so callers answer 404. Money figures are SQL
 * aggregates, not sums over a capped row fetch, wherever the page shows a
 * total. Server-only: callers lazy-import this module so the pg driver
 * stays out of static page bundles, matching the Batch B/C reads.
 */

/** The slice of getGuardUser() this module needs. */
export interface AdminViewer {
  id: string;
  role: string;
  isBanned: boolean;
  isSuspended: boolean;
}

function iso(value: Date | null): string | null {
  return value instanceof Date ? value.toISOString() : null;
}

/**
 * True only for a current admin: the guard's view and the PG profiles row
 * must both say role=admin, not banned, not suspended.
 */
export async function isActiveAdminPg(viewer: AdminViewer): Promise<boolean> {
  if (!isUuid(viewer.id) || viewer.role !== "admin" || viewer.isBanned || viewer.isSuspended) {
    return false;
  }
  const rows = await getDb()
    .select({ role: profiles.role, isBanned: profiles.isBanned, isSuspended: profiles.isSuspended })
    .from(profiles)
    .where(eq(profiles.id, viewer.id))
    .limit(1);
  const row = rows[0];
  return !!row && row.role === "admin" && !row.isBanned && !row.isSuspended;
}

async function assertAdmin(viewer: AdminViewer): Promise<void> {
  if (!(await isActiveAdminPg(viewer))) throw new Error("Forbidden");
}

interface Person {
  id: string;
  full_name: string | null;
  email: string | null;
}

/** id -> {id, full_name, email} for the people an admin list displays. */
async function peopleByIds(ids: string[]): Promise<Map<string, Person>> {
  const unique = [...new Set(ids.filter((id) => isUuid(id)))];
  const map = new Map<string, Person>();
  if (!unique.length) return map;
  const db = getDb();
  const [profileRows, emailRows] = await Promise.all([
    db
      .select({ id: profiles.id, fullName: profiles.fullName })
      .from(profiles)
      .where(inArray(profiles.id, unique)),
    db
      .select({ id: authUser.id, email: authUser.email })
      .from(authUser)
      .where(inArray(authUser.id, unique)),
  ]);
  const emails = new Map(emailRows.map((r) => [r.id, r.email]));
  for (const r of profileRows) {
    map.set(r.id, { id: r.id, full_name: r.fullName, email: emails.get(r.id) ?? null });
  }
  return map;
}

const n = (rows: { n: number }[]) => Number(rows[0]?.n ?? 0);

/** The six overview cards, as exact SQL counts. */
export async function dbAdminOverview(viewer: AdminViewer) {
  await assertAdmin(viewer);
  const db = getDb();
  const [pendingSites, openDisputes, totalUsers, flaggedUsers, activeOrders, newContact] =
    await Promise.all([
      db.select({ n: count() }).from(sites).where(eq(sites.status, "pending")),
      db.select({ n: count() }).from(disputes).where(eq(disputes.status, "open")),
      db.select({ n: count() }).from(profiles),
      db.select({ n: count() }).from(profiles).where(eq(profiles.isFlagged, true)),
      db
        .select({ n: count() })
        .from(orders)
        .where(notInArray(orders.status, ["accepted", "cancelled", "refunded"])),
      db.select({ n: count() }).from(contactMessages).where(eq(contactMessages.status, "new")),
    ]);
  return {
    pendingSites: n(pendingSites),
    openDisputes: n(openDisputes),
    totalUsers: n(totalUsers),
    flaggedUsers: n(flaggedUsers),
    activeOrders: n(activeOrders),
    newContactMessages: n(newContact),
  };
}

const ORDER_STATUSES = [
  "pending_payment",
  "awaiting_seller_site",
  "in_progress",
  "delivered",
  "accepted",
  "disputed",
  "cancelled",
  "refunded",
  "pending_seller_acceptance",
] as const;
type OrderStatus = (typeof ORDER_STATUSES)[number];

/**
 * Newest 100 orders, optionally filtered by a comma-separated status list.
 * Unknown status values never reach the enum column: a filter made only of
 * them matches nothing, as the old erroring query effectively did.
 */
export async function dbAdminOrders(viewer: AdminViewer, status?: string) {
  await assertAdmin(viewer);
  let where;
  if (status) {
    const wanted = status
      .split(",")
      .map((s) => s.trim())
      .filter((s): s is OrderStatus => (ORDER_STATUSES as readonly string[]).includes(s));
    if (!wanted.length) return [];
    where = inArray(orders.status, wanted);
  }
  const rows = await getDb()
    .select({
      id: orders.id,
      orderType: orders.orderType,
      status: orders.status,
      priceAmount: orders.priceAmount,
      anchorText: orders.anchorText,
      createdAt: orders.createdAt,
      buyerId: orders.buyerId,
      sellerId: orders.sellerId,
      domain: sites.domain,
    })
    .from(orders)
    .leftJoin(sites, eq(orders.siteId, sites.id))
    .where(where)
    .orderBy(desc(orders.createdAt))
    .limit(100);
  const people = await peopleByIds(rows.flatMap((r) => [r.buyerId, r.sellerId]));
  return rows.map((r) => ({
    id: r.id,
    order_type: r.orderType,
    status: r.status,
    price_amount: r.priceAmount,
    anchor_text: r.anchorText,
    created_at: r.createdAt.toISOString(),
    buyer: people.get(r.buyerId) ?? null,
    seller: people.get(r.sellerId) ?? null,
    sites: r.domain ? { domain: r.domain } : null,
  }));
}

/** One order (display fields only) plus its newest dispute, if any. */
export async function dbAdminOrderDetail(viewer: AdminViewer, id: string) {
  await assertAdmin(viewer);
  if (!isUuid(id)) return null;
  const db = getDb();
  const rows = await db
    .select({
      id: orders.id,
      orderType: orders.orderType,
      status: orders.status,
      priceAmount: orders.priceAmount,
      targetUrl: orders.targetUrl,
      anchorText: orders.anchorText,
      proofUrl: orders.proofUrl,
      deadlineAt: orders.deadlineAt,
      buyerId: orders.buyerId,
      sellerId: orders.sellerId,
      domain: sites.domain,
    })
    .from(orders)
    .leftJoin(sites, eq(orders.siteId, sites.id))
    .where(eq(orders.id, id))
    .limit(1);
  const r = rows[0];
  if (!r) return null;
  const [people, disputeRows] = await Promise.all([
    peopleByIds([r.buyerId, r.sellerId]),
    db
      .select({ id: disputes.id, status: disputes.status })
      .from(disputes)
      .where(eq(disputes.orderId, r.id))
      .orderBy(desc(disputes.createdAt))
      .limit(1),
  ]);
  return {
    order: {
      id: r.id,
      order_type: r.orderType,
      status: r.status,
      price_amount: r.priceAmount,
      target_url: r.targetUrl,
      anchor_text: r.anchorText,
      proof_url: r.proofUrl,
      deadline_at: iso(r.deadlineAt),
      buyer: people.get(r.buyerId) ?? null,
      seller: people.get(r.sellerId) ?? null,
      sites: r.domain ? { domain: r.domain } : null,
    },
    dispute: disputeRows[0] ?? null,
  };
}

/** All disputes, newest first, with the order fields the list shows. */
export async function dbAdminDisputes(viewer: AdminViewer) {
  await assertAdmin(viewer);
  const rows = await getDb()
    .select({
      id: disputes.id,
      reason: disputes.reason,
      status: disputes.status,
      createdAt: disputes.createdAt,
      orderId: orders.id,
      orderType: orders.orderType,
      priceAmount: orders.priceAmount,
    })
    .from(disputes)
    .leftJoin(orders, eq(disputes.orderId, orders.id))
    .orderBy(desc(disputes.createdAt));
  return rows.map((r) => ({
    id: r.id,
    reason: r.reason,
    status: r.status,
    created_at: r.createdAt.toISOString(),
    orders: r.orderId
      ? { id: r.orderId, order_type: r.orderType, price_amount: r.priceAmount }
      : null,
  }));
}

/**
 * One dispute with its order and message history. The order allowlist is
 * the fields the page renders (the old client read took the whole row);
 * messages carry no was_filtered/original_body.
 */
export async function dbAdminDisputeDetail(viewer: AdminViewer, id: string) {
  await assertAdmin(viewer);
  if (!isUuid(id)) return null;
  const db = getDb();
  const rows = await db
    .select({
      id: disputes.id,
      reason: disputes.reason,
      status: disputes.status,
      raisedBy: disputes.raisedBy,
      resolutionNotes: disputes.resolutionNotes,
      orderId: disputes.orderId,
    })
    .from(disputes)
    .where(eq(disputes.id, id))
    .limit(1);
  const d = rows[0];
  if (!d) return null;

  const [orderRows, messageRows] = await Promise.all([
    db
      .select({
        id: orders.id,
        orderType: orders.orderType,
        status: orders.status,
        priceAmount: orders.priceAmount,
        targetUrl: orders.targetUrl,
        anchorText: orders.anchorText,
        buyerId: orders.buyerId,
        sellerId: orders.sellerId,
        proofUrl: orders.proofUrl,
      })
      .from(orders)
      .where(eq(orders.id, d.orderId))
      .limit(1),
    db
      .select({
        id: messages.id,
        senderId: messages.senderId,
        body: messages.body,
        createdAt: messages.createdAt,
      })
      .from(messages)
      .where(eq(messages.orderId, d.orderId))
      .orderBy(asc(messages.createdAt)),
  ]);
  const o = orderRows[0];
  return {
    dispute: {
      id: d.id,
      reason: d.reason,
      status: d.status,
      raised_by: d.raisedBy,
      resolution_notes: d.resolutionNotes,
    },
    order: o
      ? {
          id: o.id,
          order_type: o.orderType,
          status: o.status,
          price_amount: o.priceAmount,
          target_url: o.targetUrl,
          anchor_text: o.anchorText,
          buyer_id: o.buyerId,
          seller_id: o.sellerId,
          proof_url: o.proofUrl,
        }
      : null,
    messages: messageRows.map((m) => ({
      id: m.id,
      sender_id: m.senderId,
      body: m.body,
      created_at: m.createdAt.toISOString(),
    })),
  };
}

/**
 * Payment-health checks, same windows the page states: up to 100 stuck
 * bKash/PayPal payments older than the caller's cutoff, and the 300 most
 * recent paid orders tested for a missing payment record and a missing
 * seller payout. The payout ledger read is bounded by the accepted orders'
 * own acceptance window instead of an arbitrary 2,000-row cap, which could
 * silently drop the matching entry and invent a "no payout" alarm.
 */
export async function dbAdminPaymentHealth(viewer: AdminViewer, cutoff: Date) {
  await assertAdmin(viewer);
  const db = getDb();

  const [stuckRows, orderRows] = await Promise.all([
    db
      .select({
        id: payments.id,
        orderId: payments.orderId,
        provider: payments.provider,
        amount: payments.amount,
        currency: payments.currency,
        creditAmountBdt: payments.creditAmountBdt,
        createdAt: payments.createdAt,
      })
      .from(payments)
      .where(
        and(
          eq(payments.status, "initiated"),
          inArray(payments.provider, ["bkash", "paypal"]),
          lt(payments.createdAt, cutoff)
        )
      )
      .orderBy(desc(payments.createdAt))
      .limit(100),
    db
      .select({
        id: orders.id,
        status: orders.status,
        priceAmount: orders.priceAmount,
        sellerId: orders.sellerId,
        buyerId: orders.buyerId,
        siteId: orders.siteId,
        acceptedAt: orders.acceptedAt,
        createdAt: orders.createdAt,
      })
      .from(orders)
      .where(
        and(
          eq(orders.orderType, "paid"),
          notInArray(orders.status, ["pending_payment", "cancelled", "refunded"])
        )
      )
      .orderBy(desc(orders.createdAt))
      .limit(300),
  ]);

  const paidOrders = orderRows.map((o) => ({
    id: o.id,
    status: o.status,
    price_amount: o.priceAmount,
    seller_id: o.sellerId,
    buyer_id: o.buyerId,
    site_id: o.siteId,
    accepted_at: iso(o.acceptedAt),
    created_at: o.createdAt.toISOString(),
  }));

  const orderIds = paidOrders.map((o) => o.id);
  const payRows = orderIds.length
    ? await db
        .select({ orderId: payments.orderId })
        .from(payments)
        .where(inArray(payments.orderId, orderIds))
    : [];
  const withPayment = new Set(payRows.map((p) => p.orderId));
  const missingPayment = paidOrders.filter((o) => !withPayment.has(o.id));

  const accepted = paidOrders.filter((o) => o.status === "accepted" && o.accepted_at);
  const sellerIds = [...new Set(accepted.map((o) => o.seller_id))];
  let payoutRows: {
    userId: string;
    relatedUserId: string | null;
    relatedSiteId: string | null;
    createdAt: Date;
  }[] = [];
  if (sellerIds.length) {
    const times = accepted.map((o) => new Date(o.accepted_at as string).getTime());
    payoutRows = await db
      .select({
        userId: walletLedger.userId,
        relatedUserId: walletLedger.relatedUserId,
        relatedSiteId: walletLedger.relatedSiteId,
        createdAt: walletLedger.createdAt,
      })
      .from(walletLedger)
      .where(
        and(
          eq(walletLedger.type, "seller_earning"),
          inArray(walletLedger.userId, sellerIds),
          like(walletLedger.notes, "Order payout%"),
          gte(walletLedger.createdAt, new Date(Math.min(...times) - 60_000)),
          lt(walletLedger.createdAt, new Date(Math.max(...times) + 30 * 60_000 + 1))
        )
      );
  }
  const noPayout = accepted.filter((o) => {
    const acceptedAt = new Date(o.accepted_at as string).getTime();
    return !payoutRows.some((w) => {
      if (w.userId !== o.seller_id || w.relatedUserId !== o.buyer_id || w.relatedSiteId !== o.site_id) {
        return false;
      }
      const diff = w.createdAt.getTime() - acceptedAt;
      return diff >= -60_000 && diff <= 30 * 60_000; // payout is written right after acceptance
    });
  });

  return {
    stuck: stuckRows.map((p) => ({
      id: p.id,
      order_id: p.orderId,
      provider: p.provider,
      amount: p.amount,
      currency: p.currency,
      credit_amount_bdt: p.creditAmountBdt == null ? null : Number(p.creditAmountBdt),
      created_at: p.createdAt.toISOString(),
    })),
    missingPayment,
    noPayout,
  };
}

/** Newest 100 pay-per-view unlocks (seller-set unlock charges). */
export async function dbAdminPpvUnlocks(viewer: AdminViewer) {
  await assertAdmin(viewer);
  const rows = await getDb()
    .select({
      id: siteUnlocks.id,
      siteId: siteUnlocks.siteId,
      buyerId: siteUnlocks.buyerId,
      pricePaid: siteUnlocks.pricePaid,
      platformFee: siteUnlocks.platformFee,
      sellerEarning: siteUnlocks.sellerEarning,
      earningStatus: siteUnlocks.earningStatus,
      earningReleaseAt: siteUnlocks.earningReleaseAt,
      unlockedAt: siteUnlocks.unlockedAt,
      domain: sites.domain,
    })
    .from(siteUnlocks)
    .leftJoin(sites, eq(siteUnlocks.siteId, sites.id))
    .orderBy(desc(siteUnlocks.unlockedAt))
    .limit(100);
  return rows.map((r) => ({
    id: r.id,
    site_id: r.siteId,
    buyer_id: r.buyerId,
    price_paid: r.pricePaid,
    platform_fee: r.platformFee,
    seller_earning: r.sellerEarning,
    earning_status: r.earningStatus,
    earning_release_at: iso(r.earningReleaseAt),
    unlocked_at: r.unlockedAt.toISOString(),
    sites: r.domain ? { domain: r.domain } : null,
  }));
}

/**
 * Wallet reconciliation. The wallet_reconciliation view is not in the
 * Drizzle schema and is not assumed to exist in PG, so its exact definition
 * (profiles left-joined to the per-user ledger aggregate; difference =
 * wallet_balance - ledger sum) is computed here. The mismatch count and
 * net difference are aggregates over every wallet; only the displayed rows
 * are capped, at the 500 largest absolute differences.
 */
export async function dbAdminReconciliation(viewer: AdminViewer) {
  await assertAdmin(viewer);
  const recon = sql`
    with recon as (
      select p.id as user_id, p.wallet_balance,
             coalesce(l.ledger_sum, 0) as ledger_sum,
             p.wallet_balance - coalesce(l.ledger_sum, 0) as difference,
             coalesce(l.entries, 0) as entries, l.last_entry_at
      from profiles p
      left join (
        select user_id, sum(amount) as ledger_sum, count(*) as entries,
               max(created_at) as last_entry_at
        from wallet_ledger group by user_id
      ) l on l.user_id = p.id
    )`;
  const db = getDb();
  const [totalsRes, rowsRes] = await Promise.all([
    db.execute(sql`${recon}
      select count(*)::float8 as checked,
             count(*) filter (where difference <> 0)::float8 as mismatches,
             coalesce(sum(difference) filter (where difference <> 0), 0)::float8 as net
      from recon`),
    db.execute(sql`${recon}
      select user_id, wallet_balance::float8 as wallet_balance,
             ledger_sum::float8 as ledger_sum, difference::float8 as difference,
             entries::float8 as entries, last_entry_at
      from recon where difference <> 0
      order by abs(difference) desc, user_id limit 500`),
  ]);
  const totals = totalsRes.rows[0] as
    | { checked: unknown; mismatches: unknown; net: unknown }
    | undefined;
  return {
    checked: Number(totals?.checked ?? 0),
    mismatchCount: Number(totals?.mismatches ?? 0),
    net: Number(totals?.net ?? 0),
    rows: (rowsRes.rows as Record<string, unknown>[]).map((r) => ({
      user_id: String(r.user_id),
      wallet_balance: Number(r.wallet_balance),
      ledger_sum: Number(r.ledger_sum),
      difference: Number(r.difference),
      entries: Number(r.entries),
      last_entry_at:
        r.last_entry_at instanceof Date
          ? r.last_entry_at.toISOString()
          : r.last_entry_at == null
            ? null
            : String(r.last_entry_at),
    })),
  };
}

/**
 * Revenue for the caller's window, all SQL aggregates. Semantics are the
 * page's original ones: commission/GMV from accepted orders with a
 * commission, dated by order creation; pay-per-view fees are the absolute
 * platform_fee ledger amounts; buckets are UTC days (months past 30 days),
 * matching the old ISO-string slicing; top sellers group every unlock in
 * the window by site owner, reversed ones included, as before.
 */
export async function dbAdminRevenue(viewer: AdminViewer, days: number, since: Date) {
  await assertAdmin(viewer);
  const db = getDb();
  const monthly = days > 30;
  const orderBucket = monthly
    ? sql<string>`to_char(${orders.createdAt} at time zone 'UTC', 'YYYY-MM')`
    : sql<string>`to_char(${orders.createdAt} at time zone 'UTC', 'YYYY-MM-DD')`;
  const feeBucket = monthly
    ? sql<string>`to_char(${walletLedger.createdAt} at time zone 'UTC', 'YYYY-MM')`
    : sql<string>`to_char(${walletLedger.createdAt} at time zone 'UTC', 'YYYY-MM-DD')`;

  const [commissionRows, feeRows, couponRows, withdrawalRows, sellerRows] = await Promise.all([
    db
      .select({
        bucket: orderBucket,
        commission: sql<number>`coalesce(sum(${orders.commissionAmount}), 0)::float8`,
        gmv: sql<number>`coalesce(sum(${orders.priceAmount}), 0)::float8`,
      })
      .from(orders)
      .where(
        and(
          eq(orders.status, "accepted"),
          isNotNull(orders.commissionAmount),
          gte(orders.createdAt, since)
        )
      )
      .groupBy(orderBucket),
    db
      .select({
        bucket: feeBucket,
        fees: sql<number>`coalesce(sum(abs(${walletLedger.amount})), 0)::float8`,
      })
      .from(walletLedger)
      .where(and(eq(walletLedger.type, "platform_fee"), gte(walletLedger.createdAt, since)))
      .groupBy(feeBucket),
    db
      .select({
        total: sql<number>`coalesce(sum(${couponRedemptions.discountAmount}), 0)::float8`,
      })
      .from(couponRedemptions)
      .where(gte(couponRedemptions.createdAt, since)),
    db
      .select({ total: sql<number>`coalesce(sum(${withdrawalRequests.amount}), 0)::float8` })
      .from(withdrawalRequests)
      .where(inArray(withdrawalRequests.status, ["pending", "approved"])),
    db
      .select({
        // One label per owner; the old row scan kept whichever site came
        // first, min() is the deterministic equivalent.
        domain: sql<string>`min(${sites.domain})`,
        total: sql<number>`coalesce(sum(${siteUnlocks.sellerEarning}), 0)::float8`,
        unlocks: count(),
      })
      .from(siteUnlocks)
      .innerJoin(sites, eq(siteUnlocks.siteId, sites.id))
      .where(gte(siteUnlocks.unlockedAt, since))
      .groupBy(sites.ownerId)
      .orderBy(sql`coalesce(sum(${siteUnlocks.sellerEarning}), 0) desc`)
      .limit(10),
  ]);

  const buckets = new Map<string, { date: string; commission: number; payPerView: number }>();
  const bucketFor = (key: string) => {
    let b = buckets.get(key);
    if (!b) {
      b = { date: key, commission: 0, payPerView: 0 };
      buckets.set(key, b);
    }
    return b;
  };
  let commissionTotal = 0;
  let gmvFromOrders = 0;
  for (const r of commissionRows) {
    bucketFor(r.bucket).commission += Number(r.commission);
    commissionTotal += Number(r.commission);
    gmvFromOrders += Number(r.gmv);
  }
  let ppvFeeTotal = 0;
  for (const r of feeRows) {
    bucketFor(r.bucket).payPerView += Number(r.fees);
    ppvFeeTotal += Number(r.fees);
  }

  return {
    commissionTotal,
    gmvFromOrders,
    ppvFeeTotal,
    couponCostTotal: Number(couponRows[0]?.total ?? 0),
    pendingWithdrawalTotal: Number(withdrawalRows[0]?.total ?? 0),
    rows: [...buckets.values()].sort((a, b) => (a.date < b.date ? 1 : -1)),
    topSellers: sellerRows.map((s) => ({
      domain: s.domain,
      total: Number(s.total),
      unlocks: Number(s.unlocks),
    })),
  };
}

const LEDGER_TYPES = [
  "topup",
  "unlock_spend",
  "seller_earning",
  "platform_fee",
  "withdrawal",
  "order_refund",
  "admin_adjustment",
];

/**
 * Newest 200 wallet-ledger entries, optionally by type and/or user. The
 * type must be one the page offers and a user filter must be a uuid;
 * anything else matches nothing rather than widening the read.
 */
export async function dbAdminWalletLedger(
  viewer: AdminViewer,
  filter: { type?: string | null; userId?: string | null }
) {
  await assertAdmin(viewer);
  const conditions = [];
  if (filter.type && filter.type !== "all") {
    if (!LEDGER_TYPES.includes(filter.type)) return [];
    conditions.push(eq(walletLedger.type, filter.type));
  }
  const userId = filter.userId?.trim();
  if (userId) {
    if (!isUuid(userId)) return [];
    conditions.push(eq(walletLedger.userId, userId));
  }
  const rows = await getDb()
    .select({
      id: walletLedger.id,
      userId: walletLedger.userId,
      type: walletLedger.type,
      amount: walletLedger.amount,
      balanceAfter: walletLedger.balanceAfter,
      provider: walletLedger.provider,
      notes: walletLedger.notes,
      createdAt: walletLedger.createdAt,
      relatedSiteId: walletLedger.relatedSiteId,
      fullName: profiles.fullName,
      domain: sites.domain,
    })
    .from(walletLedger)
    .leftJoin(profiles, eq(walletLedger.userId, profiles.id))
    .leftJoin(sites, eq(walletLedger.relatedSiteId, sites.id))
    .where(conditions.length ? and(...conditions) : undefined)
    .orderBy(desc(walletLedger.createdAt))
    .limit(200);
  return rows.map((r) => ({
    id: r.id,
    user_id: r.userId,
    type: r.type,
    amount: r.amount,
    balance_after: r.balanceAfter,
    provider: r.provider,
    notes: r.notes,
    created_at: r.createdAt.toISOString(),
    related_site_id: r.relatedSiteId,
    profiles: { full_name: r.fullName },
    sites: r.domain ? { domain: r.domain } : null,
  }));
}

/** All withdrawal requests, newest first (payout fields the list shows). */
export async function dbAdminWithdrawals(viewer: AdminViewer) {
  await assertAdmin(viewer);
  const rows = await getDb()
    .select({
      id: withdrawalRequests.id,
      userId: withdrawalRequests.userId,
      amount: withdrawalRequests.amount,
      bkashNumber: withdrawalRequests.bkashNumber,
      method: withdrawalRequests.method,
      accountNumber: withdrawalRequests.accountNumber,
      accountName: withdrawalRequests.accountName,
      bankName: withdrawalRequests.bankName,
      status: withdrawalRequests.status,
      requestedAt: withdrawalRequests.requestedAt,
      fullName: profiles.fullName,
    })
    .from(withdrawalRequests)
    .leftJoin(profiles, eq(withdrawalRequests.userId, profiles.id))
    .orderBy(desc(withdrawalRequests.requestedAt));
  return rows.map((r) => ({
    id: r.id,
    user_id: r.userId,
    amount: r.amount,
    bkash_number: r.bkashNumber,
    method: r.method,
    account_number: r.accountNumber,
    account_name: r.accountName,
    bank_name: r.bankName,
    status: r.status,
    requested_at: r.requestedAt.toISOString(),
    profiles: { full_name: r.fullName },
  }));
}

/** One withdrawal request with the payout destination the admin pays to. */
export async function dbAdminWithdrawalDetail(viewer: AdminViewer, id: string) {
  await assertAdmin(viewer);
  if (!isUuid(id)) return null;
  const rows = await getDb()
    .select({
      id: withdrawalRequests.id,
      userId: withdrawalRequests.userId,
      amount: withdrawalRequests.amount,
      bkashNumber: withdrawalRequests.bkashNumber,
      method: withdrawalRequests.method,
      accountNumber: withdrawalRequests.accountNumber,
      accountName: withdrawalRequests.accountName,
      bankName: withdrawalRequests.bankName,
      bankBranch: withdrawalRequests.bankBranch,
      routingNumber: withdrawalRequests.routingNumber,
      transactionId: withdrawalRequests.transactionId,
      proofUrl: withdrawalRequests.proofUrl,
      status: withdrawalRequests.status,
      adminNote: withdrawalRequests.adminNote,
      requestedAt: withdrawalRequests.requestedAt,
      processedAt: withdrawalRequests.processedAt,
      fullName: profiles.fullName,
    })
    .from(withdrawalRequests)
    .leftJoin(profiles, eq(withdrawalRequests.userId, profiles.id))
    .where(eq(withdrawalRequests.id, id))
    .limit(1);
  const r = rows[0];
  if (!r) return null;
  return {
    id: r.id,
    user_id: r.userId,
    amount: r.amount,
    bkash_number: r.bkashNumber,
    method: r.method,
    account_number: r.accountNumber,
    account_name: r.accountName,
    bank_name: r.bankName,
    bank_branch: r.bankBranch,
    routing_number: r.routingNumber,
    transaction_id: r.transactionId,
    proof_url: r.proofUrl,
    status: r.status,
    admin_note: r.adminNote,
    requested_at: r.requestedAt.toISOString(),
    processed_at: iso(r.processedAt),
    profiles: { full_name: r.fullName },
  };
}

/** All support tickets, newest activity first. Guest tokens never leave PG. */
export async function dbAdminSupportTickets(viewer: AdminViewer) {
  await assertAdmin(viewer);
  const rows = await getDb()
    .select({
      id: supportTickets.id,
      name: supportTickets.name,
      email: supportTickets.email,
      subject: supportTickets.subject,
      status: supportTickets.status,
      createdAt: supportTickets.createdAt,
      updatedAt: supportTickets.updatedAt,
    })
    .from(supportTickets)
    .orderBy(desc(supportTickets.updatedAt));
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    email: r.email,
    subject: r.subject,
    status: r.status,
    created_at: r.createdAt.toISOString(),
    updated_at: r.updatedAt.toISOString(),
  }));
}

/** One ticket with its messages; no access token, no user id. */
export async function dbAdminSupportTicket(viewer: AdminViewer, id: string) {
  await assertAdmin(viewer);
  if (!isUuid(id)) return null;
  const db = getDb();
  const rows = await db
    .select({
      id: supportTickets.id,
      name: supportTickets.name,
      email: supportTickets.email,
      subject: supportTickets.subject,
      status: supportTickets.status,
      createdAt: supportTickets.createdAt,
    })
    .from(supportTickets)
    .where(eq(supportTickets.id, id))
    .limit(1);
  const t = rows[0];
  if (!t) return null;
  const messageRows = await db
    .select({
      id: supportTicketMessages.id,
      senderType: supportTicketMessages.senderType,
      senderName: supportTicketMessages.senderName,
      body: supportTicketMessages.body,
      createdAt: supportTicketMessages.createdAt,
    })
    .from(supportTicketMessages)
    .where(eq(supportTicketMessages.ticketId, t.id))
    .orderBy(asc(supportTicketMessages.createdAt));
  return {
    ticket: {
      id: t.id,
      name: t.name,
      email: t.email,
      subject: t.subject,
      status: t.status,
      created_at: t.createdAt.toISOString(),
    },
    messages: messageRows.map((m) => ({
      id: m.id,
      sender_type: m.senderType,
      sender_name: m.senderName,
      body: m.body,
      created_at: m.createdAt.toISOString(),
    })),
  };
}

/** All contact-form messages, newest first. */
export async function dbAdminContactMessages(viewer: AdminViewer) {
  await assertAdmin(viewer);
  const rows = await getDb()
    .select({
      id: contactMessages.id,
      name: contactMessages.name,
      email: contactMessages.email,
      message: contactMessages.message,
      status: contactMessages.status,
      createdAt: contactMessages.createdAt,
    })
    .from(contactMessages)
    .orderBy(desc(contactMessages.createdAt));
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    email: r.email,
    message: r.message,
    status: r.status,
    created_at: r.createdAt.toISOString(),
  }));
}

/**
 * Cron run rows, or null when the read fails (the table may not be applied
 * yet — the pages show every job as "never run" instead of crashing).
 */
async function cronRunRows() {
  try {
    const rows = await getDb()
      .select({
        name: cronRuns.name,
        lastFinishedAt: cronRuns.lastFinishedAt,
        lastOkAt: cronRuns.lastOkAt,
        lastStatus: cronRuns.lastStatus,
        lastHttp: cronRuns.lastHttp,
        lastDurationMs: cronRuns.lastDurationMs,
      })
      .from(cronRuns);
    return rows.map((r) => ({
      name: r.name,
      last_finished_at: iso(r.lastFinishedAt),
      last_ok_at: iso(r.lastOkAt),
      last_status: r.lastStatus,
      last_http: r.lastHttp,
      last_duration_ms: r.lastDurationMs,
    }));
  } catch {
    return null;
  }
}

/**
 * Operations page data. Queue health and paid-tool usage are SQL counts /
 * aggregates over the whole window (the old reads capped open tasks at
 * 2,000 and usage at 20,000 rows, so the figures quietly went wrong past
 * that); the health thresholds match lib/ops-summary.ts taskHealth
 * (queued 6h+ overdue, running locked 30+ minutes) and the usage summary
 * shape/refund rate match summarizeUsage. Failed tasks still list the
 * newest 50, with the true 7-day count beside them. Task payloads and
 * results are never selected; last_error is, because the page exists to
 * show the admin why a job failed.
 */
export async function dbAdminOperations(viewer: AdminViewer, now: Date) {
  await assertAdmin(viewer);
  const db = getDb();
  const daysAgo = (d: number) => new Date(now.getTime() - d * 86_400_000);

  const [queued, overdue, stuck, failedCount, succeeded24, failedRows, usageRows, cronRows] =
    await Promise.all([
      db.select({ n: count() }).from(tasks).where(eq(tasks.status, "queued")),
      db
        .select({ n: count() })
        .from(tasks)
        .where(and(eq(tasks.status, "queued"), lt(tasks.runAt, new Date(now.getTime() - 6 * 3_600_000)))),
      db
        .select({ n: count() })
        .from(tasks)
        .where(
          and(
            eq(tasks.status, "running"),
            isNotNull(tasks.lockedAt),
            lt(tasks.lockedAt, new Date(now.getTime() - 30 * 60_000))
          )
        ),
      db
        .select({ n: count() })
        .from(tasks)
        .where(and(eq(tasks.status, "failed"), gte(tasks.createdAt, daysAgo(7)))),
      db
        .select({ n: count() })
        .from(tasks)
        .where(and(eq(tasks.status, "succeeded"), gte(tasks.finishedAt, daysAgo(1)))),
      db
        .select({
          id: tasks.id,
          type: tasks.type,
          attempts: tasks.attempts,
          maxAttempts: tasks.maxAttempts,
          lastError: tasks.lastError,
          finishedAt: tasks.finishedAt,
          createdAt: tasks.createdAt,
          userId: tasks.userId,
        })
        .from(tasks)
        .where(and(eq(tasks.status, "failed"), gte(tasks.createdAt, daysAgo(7))))
        .orderBy(desc(tasks.createdAt))
        .limit(50),
      db
        .select({
          action: usageCharges.action,
          status: usageCharges.status,
          n: count(),
          amount: sql<number>`coalesce(sum(${usageCharges.amount}), 0)::float8`,
        })
        .from(usageCharges)
        .where(gte(usageCharges.createdAt, daysAgo(30)))
        .groupBy(usageCharges.action, usageCharges.status),
      cronRunRows(),
    ]);

  const people = await peopleByIds(
    failedRows.map((t) => t.userId).filter((x): x is string => !!x)
  );

  const usage = new Map<
    string,
    { action: string; charged: number; chargedAmount: number; refunded: number; refundedAmount: number; free: number; refundRate: number }
  >();
  for (const r of usageRows) {
    const e =
      usage.get(r.action) ??
      { action: r.action, charged: 0, chargedAmount: 0, refunded: 0, refundedAmount: 0, free: 0, refundRate: 0 };
    if (r.status === "charged") {
      e.charged += Number(r.n);
      e.chargedAmount += Number(r.amount);
    } else if (r.status === "refunded") {
      e.refunded += Number(r.n);
      e.refundedAmount += Number(r.amount);
    } else if (r.status === "free") {
      e.free += Number(r.n);
    }
    usage.set(r.action, e);
  }
  const usageSummary = [...usage.values()];
  for (const e of usageSummary) {
    const paid = e.charged + e.refunded;
    e.refundRate = paid > 0 ? Math.round((e.refunded / paid) * 1000) / 10 : 0;
  }
  usageSummary.sort((a, b) => b.chargedAmount - a.chargedAmount);

  return {
    queued: n(queued),
    overdueQueued: n(overdue),
    stuckRunning: n(stuck),
    failedCount: n(failedCount),
    succeeded24: n(succeeded24),
    failed: failedRows.map((t) => ({
      id: t.id,
      type: t.type,
      attempts: t.attempts,
      max_attempts: t.maxAttempts,
      last_error: t.lastError,
      finished_at: iso(t.finishedAt),
      created_at: t.createdAt.toISOString(),
      user_id: t.userId,
      user_name: t.userId ? (people.get(t.userId)?.full_name ?? null) : null,
    })),
    usageRows: usageSummary,
    cronRows: cronRows ?? [],
    cronTableMissing: cronRows === null,
  };
}

/** The database numbers lib/launch-readiness.ts evaluates. */
export async function dbAdminLaunchData(
  viewer: AdminViewer,
  testMoneyThreshold: number,
  failedSince: Date
) {
  await assertAdmin(viewer);
  const db = getDb();
  const [approved, verified, balances, pending, failed, signupRows, aiProviders, cronRows] = await Promise.all([
    db.select({ n: count() }).from(sites).where(eq(sites.status, "approved")),
    db
      .select({ n: count() })
      .from(sites)
      .where(and(eq(sites.status, "approved"), isNotNull(sites.drVerified))),
    db
      .select({ fullName: profiles.fullName, walletBalance: profiles.walletBalance })
      .from(profiles)
      .where(gt(profiles.walletBalance, testMoneyThreshold))
      .orderBy(desc(profiles.walletBalance))
      .limit(20),
    db
      .select({ n: count() })
      .from(withdrawalRequests)
      .where(inArray(withdrawalRequests.status, ["pending", "approved"])),
    db
      .select({ n: count() })
      .from(tasks)
      .where(and(eq(tasks.status, "failed"), gte(tasks.createdAt, failedSince))),
    db
      .select({ value: siteSettings.value })
      .from(siteSettings)
      .where(eq(siteSettings.key, "signup_open"))
      .limit(1),
    // COUNT only for the launch checklist's content/project AI check:
    // enabled AI providers holding a stored encrypted key. The encrypted
    // key column is named in the WHERE (non-empty) but never selected, so
    // no key material — encrypted or otherwise — leaves this query.
    db
      .select({ n: count() })
      .from(apiProviders)
      .where(
        and(
          eq(apiProviders.kind, "ai"),
          eq(apiProviders.enabled, true),
          sql`length(trim(${apiProviders.apiKeyEncrypted})) > 0`
        )
      ),
    cronRunRows(),
  ]);
  return {
    approvedSites: n(approved),
    verifiedSites: n(verified),
    testMoneyAccounts: balances.map((p) => ({
      name: p.fullName ?? "User",
      balance: Number(p.walletBalance),
    })),
    pendingWithdrawals: n(pending),
    failedTasks7d: n(failed),
    // Fail closed, matching the server signup gate: only an explicit
    // "on" row counts as open.
    signupOpen: signupRows[0]?.value === "on",
    enabledAiProvidersWithKey: n(aiProviders),
    cronRows: cronRows ?? [],
  };
}

