import { and, asc, count, desc, eq, gte, inArray, notInArray, or } from "drizzle-orm";
import { getDb } from "../client";
import {
  notifications,
  orders,
  profiles,
  referralCredits,
  sites,
  siteUnlocks,
  walletBonuses,
  walletLedger,
  watchlists,
  withdrawalRequests,
} from "../schema";

/**
 * Dashboard reads on AdminBolt PostgreSQL (migration Batch 6).
 * Gated by DB_READS=on; callers lazy-import this module only when the flag
 * is on (so pg never loads otherwise) and fall back to Supabase on error.
 * Auth identity still comes from the existing Supabase session — the
 * caller passes that user id in.
 *
 * There is no RLS on AdminBolt, so EVERY query here carries an explicit
 * owner/user scope (owner_id / buyer_id|seller_id / user_id / referrer_id)
 * as the RLS replacement. Never add a query to this file without one.
 *
 * Return shapes mirror the Supabase rows the pages already consume
 * (snake_case fields, ISO date strings, PostgREST-style embedded
 * `sites: { domain }` objects) so wiring is drop-in. Money is read-only
 * here; the only write is the notification mark-read (Batch 9C), which
 * must move with the DB_READS bell reads or the next poll would
 * resurrect already-read notifications.
 */

function iso(value: Date | null): string | null {
  return value instanceof Date ? value.toISOString() : null;
}

export interface DashboardProfile {
  full_name: string | null;
  role: string;
  wallet_balance: number;
}

/** The caller's own profile basics (role / name / wallet balance). */
export async function dbDashboardProfile(userId: string): Promise<DashboardProfile | null> {
  const [row] = await getDb()
    .select({
      full_name: profiles.fullName,
      role: profiles.role,
      wallet_balance: profiles.walletBalance,
    })
    .from(profiles)
    .where(eq(profiles.id, userId))
    .limit(1);
  return row ?? null;
}

export interface DashboardOverviewStats {
  my_sites_count: number;
  pending_sites_count: number;
  active_orders_count: number;
  needs_action_count: number;
  watchlist_count: number;
  open_disputes_count: number;
  /** This month's released paid sales (same definition as the commission
   *  calc in /api/orders/[id]/accept, which is what keeps the widget
   *  honest). Fetched regardless of role; empty for pure buyers. */
  month_orders: { price_amount: number | null }[];
}

/** Overview stat cards, scoped to the signed-in user on every count. */
export async function dbDashboardOverview(
  userId: string,
  monthStartISO: string
): Promise<DashboardOverviewStats> {
  const db = getDb();
  const mine = or(eq(orders.buyerId, userId), eq(orders.sellerId, userId));
  const [
    mySites,
    pendingSites,
    activeOrders,
    needsAction,
    watchlist,
    disputes,
    monthOrders,
  ] = await Promise.all([
    db.select({ n: count() }).from(sites).where(eq(sites.ownerId, userId)),
    db
      .select({ n: count() })
      .from(sites)
      .where(and(eq(sites.ownerId, userId), eq(sites.status, "pending"))),
    db
      .select({ n: count() })
      .from(orders)
      .where(and(mine, notInArray(orders.status, ["accepted", "cancelled", "refunded"]))),
    db
      .select({ n: count() })
      .from(orders)
      .where(
        and(
          eq(orders.sellerId, userId),
          inArray(orders.status, ["pending_seller_acceptance", "awaiting_seller_site", "in_progress"])
        )
      ),
    db.select({ n: count() }).from(watchlists).where(eq(watchlists.userId, userId)),
    db
      .select({ n: count() })
      .from(orders)
      .where(and(mine, eq(orders.status, "disputed"))),
    db
      .select({ price_amount: orders.priceAmount })
      .from(orders)
      .where(
        and(
          eq(orders.sellerId, userId),
          eq(orders.orderType, "paid"),
          eq(orders.status, "accepted"),
          gte(orders.acceptedAt, new Date(monthStartISO))
        )
      ),
  ]);
  const n = (rows: { n: number }[]) => Number(rows[0]?.n ?? 0);
  return {
    my_sites_count: n(mySites),
    pending_sites_count: n(pendingSites),
    active_orders_count: n(activeOrders),
    needs_action_count: n(needsAction),
    watchlist_count: n(watchlist),
    open_disputes_count: n(disputes),
    month_orders: monthOrders,
  };
}

export interface MySiteRow {
  id: string;
  domain: string | null;
  niche: string;
  status: string;
  da: number | null;
  dr: number | null;
  dr_verified: number | null;
  organic_traffic: number | null;
  price_amount: number | null;
  pay_per_view_enabled: boolean;
  view_price: number | null;
  access_duration_days: number | null;
}

/** "My sites" list — owner-scoped, newest first. The real (unmasked)
 *  domain is correct here: these are the owner's own listings, exactly
 *  what the Supabase `sites` read returned under RLS. */
export async function dbMySites(userId: string): Promise<MySiteRow[]> {
  return getDb()
    .select({
      id: sites.id,
      domain: sites.domain,
      niche: sites.niche,
      status: sites.status,
      da: sites.da,
      dr: sites.dr,
      dr_verified: sites.drVerified,
      organic_traffic: sites.organicTraffic,
      price_amount: sites.priceAmount,
      pay_per_view_enabled: sites.payPerViewEnabled,
      view_price: sites.viewPrice,
      access_duration_days: sites.accessDurationDays,
    })
    .from(sites)
    .where(eq(sites.ownerId, userId))
    .orderBy(desc(sites.createdAt));
}

export interface MyOrderRow {
  id: string;
  site_id: string;
  order_type: string;
  status: string;
  target_url: string;
  anchor_text: string;
  price_amount: number | null;
  buyer_id: string;
  seller_id: string;
  created_at: string;
  sites: { domain: string | null } | null;
}

/** Orders list, both sides — scoped to buyer_id OR seller_id = caller,
 *  newest first, with the PostgREST-style embedded site domain. */
export async function dbMyOrders(userId: string): Promise<MyOrderRow[]> {
  const rows = await getDb()
    .select({
      id: orders.id,
      site_id: orders.siteId,
      order_type: orders.orderType,
      status: orders.status,
      target_url: orders.targetUrl,
      anchor_text: orders.anchorText,
      price_amount: orders.priceAmount,
      buyer_id: orders.buyerId,
      seller_id: orders.sellerId,
      created_at: orders.createdAt,
      site_domain: sites.domain,
    })
    .from(orders)
    .leftJoin(sites, eq(orders.siteId, sites.id))
    .where(or(eq(orders.buyerId, userId), eq(orders.sellerId, userId)))
    .orderBy(desc(orders.createdAt));
  return rows.map(({ site_domain, created_at, ...row }) => ({
    ...row,
    created_at: iso(created_at) as string,
    sites: site_domain != null ? { domain: site_domain } : null,
  }));
}

export interface WalletData {
  entries: {
    id: string;
    type: string;
    amount: number;
    balance_after: number;
    related_site_id: string | null;
    notes: string | null;
    created_at: string;
    sites: { domain: string | null } | null;
  }[];
  pending_earnings: {
    seller_earning: number;
    earning_release_at: string | null;
    sites: { owner_id: string; domain: string | null };
  }[];
  referral_credits: { amount: number }[];
  withdrawal_requests: {
    id: string;
    amount: number;
    bkash_number: string | null;
    method: string;
    account_number: string | null;
    account_name: string | null;
    bank_name: string | null;
    transaction_id: string | null;
    proof_url: string | null;
    status: string;
    admin_note: string | null;
    requested_at: string;
  }[];
  bonus_rows: { remaining: number }[];
}

/**
 * Wallet page reads — balance itself comes from dbDashboardProfile.
 * Every leg is user-scoped: ledger/withdrawals/bonuses by user_id,
 * referral credits by referrer_id, pending pay-per-view earnings by the
 * joined site's owner_id. Read-only; top-ups/withdrawals stay Supabase.
 */
export async function dbWallet(userId: string): Promise<WalletData> {
  const db = getDb();
  const [entries, pendingEarnings, credits, withdrawals, bonuses] = await Promise.all([
    db
      .select({
        id: walletLedger.id,
        type: walletLedger.type,
        amount: walletLedger.amount,
        balance_after: walletLedger.balanceAfter,
        related_site_id: walletLedger.relatedSiteId,
        notes: walletLedger.notes,
        created_at: walletLedger.createdAt,
        site_domain: sites.domain,
      })
      .from(walletLedger)
      .leftJoin(sites, eq(walletLedger.relatedSiteId, sites.id))
      .where(eq(walletLedger.userId, userId))
      .orderBy(desc(walletLedger.createdAt))
      .limit(100),
    db
      .select({
        seller_earning: siteUnlocks.sellerEarning,
        earning_release_at: siteUnlocks.earningReleaseAt,
        owner_id: sites.ownerId,
        domain: sites.domain,
      })
      .from(siteUnlocks)
      .innerJoin(sites, eq(siteUnlocks.siteId, sites.id))
      .where(and(eq(sites.ownerId, userId), eq(siteUnlocks.earningStatus, "pending")))
      .orderBy(asc(siteUnlocks.earningReleaseAt)),
    db
      .select({ amount: referralCredits.amount })
      .from(referralCredits)
      .where(eq(referralCredits.referrerId, userId)),
    db
      .select({
        id: withdrawalRequests.id,
        amount: withdrawalRequests.amount,
        bkash_number: withdrawalRequests.bkashNumber,
        method: withdrawalRequests.method,
        account_number: withdrawalRequests.accountNumber,
        account_name: withdrawalRequests.accountName,
        bank_name: withdrawalRequests.bankName,
        transaction_id: withdrawalRequests.transactionId,
        proof_url: withdrawalRequests.proofUrl,
        status: withdrawalRequests.status,
        admin_note: withdrawalRequests.adminNote,
        requested_at: withdrawalRequests.requestedAt,
      })
      .from(withdrawalRequests)
      .where(eq(withdrawalRequests.userId, userId))
      .orderBy(desc(withdrawalRequests.requestedAt))
      .limit(20),
    db
      .select({ remaining: walletBonuses.remaining })
      .from(walletBonuses)
      .where(and(eq(walletBonuses.userId, userId), eq(walletBonuses.status, "granted"))),
  ]);

  return {
    entries: entries.map(({ site_domain, created_at, ...row }) => ({
      ...row,
      created_at: iso(created_at) as string,
      sites: site_domain != null ? { domain: site_domain } : null,
    })),
    pending_earnings: pendingEarnings.map((e) => ({
      seller_earning: e.seller_earning,
      earning_release_at: iso(e.earning_release_at),
      sites: { owner_id: e.owner_id, domain: e.domain },
    })),
    referral_credits: credits,
    withdrawal_requests: withdrawals.map((r) => ({
      ...r,
      requested_at: iso(r.requested_at) as string,
    })),
    // numeric columns come back as strings from pg; Supabase returned
    // numbers, so convert to keep the shape identical.
    bonus_rows: bonuses.map((b) => ({ remaining: Number(b.remaining ?? 0) })),
  };
}

export interface NotificationRow {
  id: string;
  type: string;
  title: string;
  body: string | null;
  link: string | null;
  read: boolean;
  created_at: string;
}

/** Notification bell list — user-scoped, newest first. Served to the
 *  bell's 30s poll (Batch 9C) via GET /api/notifications in PG mode. */
export async function dbNotifications(userId: string, limit = 20): Promise<NotificationRow[]> {
  const rows = await getDb()
    .select({
      id: notifications.id,
      type: notifications.type,
      title: notifications.title,
      body: notifications.body,
      link: notifications.link,
      read: notifications.read,
      created_at: notifications.createdAt,
    })
    .from(notifications)
    .where(eq(notifications.userId, userId))
    .orderBy(desc(notifications.createdAt))
    .limit(Math.min(100, Math.max(1, limit)));
  return rows.map((r) => ({ ...r, created_at: iso(r.created_at) as string }));
}

/**
 * Mark the caller's own notifications read (Batch 9C, PG mode only —
 * the API route gates on DB_READS, same flag as the bell reads).
 * Scoped by user_id as the RLS replacement: ids belonging to anyone
 * else are silently ignored. Returns how many rows flipped.
 */
export async function dbMarkNotificationsRead(userId: string, ids: string[]): Promise<number> {
  if (!ids.length) return 0;
  const rows = await getDb()
    .update(notifications)
    .set({ read: true })
    .where(
      and(
        eq(notifications.userId, userId),
        inArray(notifications.id, ids),
        eq(notifications.read, false)
      )
    )
    .returning({ id: notifications.id });
  return rows.length;
}
