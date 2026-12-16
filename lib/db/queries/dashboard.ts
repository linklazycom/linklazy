import {
  and,
  asc,
  avg,
  count,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNull,
  lte,
  ne,
  notInArray,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { getDb } from "../client";
import {
  creditsLedger,
  notifications,
  orders,
  profiles,
  referralCredits,
  reviews,
  sites,
  siteSettings,
  siteUnlocks,
  walletBonuses,
  walletLedger,
  watchlists,
  withdrawalRequests,
} from "../schema";
import { dbApprovedListingCounts, maskDomain } from "./public";
import { normalizeFlag } from "../../flag-value";
import { browseSortOrder, effectiveDr } from "./browse";
import { clampFilterNumber, METRIC_MAX, METRIC_MIN, PRICE_FILTER_MAX, type BrowseSort } from "@/lib/browse-filters";

/**
 * Dashboard reads on AdminBolt PostgreSQL (migration Batch 6, extended
 * in Batch B part 1). Callers lazy-import this module so the pg driver
 * stays out of their static bundles; the Batch B pages have no Supabase
 * fallback (production DB_READS/AUTH_PG/DB_WRITES are on, and a fallback
 * would read state the PG writes no longer update). Identity comes from
 * getGuardUser() in the caller, which passes the user id / viewer in —
 * never an id from the request.
 *
 * There is no RLS on AdminBolt, so EVERY query here carries an explicit
 * owner/user scope (owner_id / buyer_id|seller_id / user_id / referrer_id)
 * as the RLS replacement. Never add a query to this file without one.
 *
 * Listing domains follow lib/db/queries/site-detail.ts exactly: the
 * real domain only for the owner, a non-banned admin, an active PPV
 * wallet unlock (unexpired, not reversed) or a legacy quota unlock
 * (credits_ledger 'unlock_spend'); everyone else gets the masked form,
 * decided here on the server so a real domain never reaches a client
 * component payload. Seller bylines are always "Verified Seller" — the
 * real seller name / avatar columns are never even selected.
 *
 * Return shapes mirror the rows the pages already consume
 * (snake_case fields, ISO date strings, PostgREST-style embedded
 * `sites: { domain }` objects) so wiring is drop-in. Money is read-only
 * here; the only write is the notification mark-read (Batch 9C), which
 * must move with the DB_READS bell reads or the next poll would
 * resurrect already-read notifications.
 */

function iso(value: Date | null): string | null {
  return value instanceof Date ? value.toISOString() : null;
}

/** The slice of getGuardUser() the listing reads need. */
export interface DashboardViewer {
  id: string;
  role: string;
  isBanned: boolean;
}

/** A banned admin gets no admin sight (matching site-detail.ts). */
function isNonBannedAdmin(viewer: { role: string; isBanned: boolean } | undefined): boolean {
  return viewer?.role === "admin" && !viewer.isBanned;
}

/**
 * Sites (of the given ids) this user has actively unlocked, with the
 * exact site-detail.ts definition: a PPV wallet unlock that is
 * unexpired and not reversed, or a legacy quota unlock
 * (credits_ledger 'unlock_spend'). Both legs are scoped to the user.
 */
async function dbUnlockedSiteIds(userId: string, siteIds: string[]): Promise<Set<string>> {
  const ids = [...new Set(siteIds)];
  if (!ids.length) return new Set();
  const db = getDb();
  const [walletUnlocks, quotaUnlocks] = await Promise.all([
    db
      .select({ siteId: siteUnlocks.siteId })
      .from(siteUnlocks)
      .where(
        and(
          eq(siteUnlocks.buyerId, userId),
          inArray(siteUnlocks.siteId, ids),
          or(isNull(siteUnlocks.expiresAt), gt(siteUnlocks.expiresAt, new Date())),
          ne(siteUnlocks.earningStatus, "reversed")
        )
      ),
    db
      .select({ siteId: creditsLedger.relatedSiteId })
      .from(creditsLedger)
      .where(
        and(
          eq(creditsLedger.userId, userId),
          eq(creditsLedger.type, "unlock_spend"),
          inArray(creditsLedger.relatedSiteId, ids)
        )
      ),
  ]);
  const unlocked = new Set<string>();
  for (const r of walletUnlocks) unlocked.add(r.siteId);
  for (const r of quotaUnlocks) if (r.siteId) unlocked.add(r.siteId);
  return unlocked;
}

/** Real domain only for owner / non-banned admin / active unlock. */
function visibleDomain(
  domain: string | null,
  ownerId: string | null,
  userId: string,
  viewer: { role: string; isBanned: boolean } | undefined,
  unlocked: boolean
): string | null {
  const canSee = unlocked || ownerId === userId || isNonBannedAdmin(viewer);
  return canSee ? domain : maskDomain(domain);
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

export interface DashboardOverviewSettings {
  /** site_settings bdt_per_usd, 125 when missing/invalid (as before). */
  bdt_per_usd: number;
  /** site_settings feature_tool_watchlist, on when missing (as before). */
  watchlist_enabled: boolean;
}

/**
 * The two site_settings values the overview page needs, in one PG query.
 * Replaces lib/exchange-rate.ts (which took a Supabase client) and the
 * feature-flag read for this page; defaults match both helpers.
 */
export async function dbDashboardOverviewSettings(): Promise<DashboardOverviewSettings> {
  const rows = await getDb()
    .select({ key: siteSettings.key, value: siteSettings.value })
    .from(siteSettings)
    .where(inArray(siteSettings.key, ["bdt_per_usd", "feature_tool_watchlist"]));
  const byKey = new Map(rows.map((r) => [r.key, r.value]));
  const rate = Number(byKey.get("bdt_per_usd") ?? 125);
  return {
    bdt_per_usd: Number.isFinite(rate) && rate > 0 ? rate : 125,
    watchlist_enabled: normalizeFlag(byKey.get("feature_tool_watchlist"), true),
  };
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
 *  domain is correct here: these are the owner's own listings. */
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

/**
 * Orders list, both sides — scoped to buyer_id OR seller_id = caller,
 * newest first, with the PostgREST-style embedded site domain. The
 * domain follows the site-detail rule (owner / non-banned admin /
 * active unlock, otherwise masked): being an order party alone does
 * not reveal it, so a buyer whose unlock expired or was reversed sees
 * the masked form here too. `viewer` only adds non-banned-admin sight;
 * omitting it is the safe default.
 */
export async function dbMyOrders(
  userId: string,
  viewer?: { role: string; isBanned: boolean }
): Promise<MyOrderRow[]> {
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
      site_owner_id: sites.ownerId,
    })
    .from(orders)
    .leftJoin(sites, eq(orders.siteId, sites.id))
    .where(or(eq(orders.buyerId, userId), eq(orders.sellerId, userId)))
    .orderBy(desc(orders.createdAt));
  const unlockedIds = await dbUnlockedSiteIds(userId, rows.map((r) => r.site_id));
  return rows.map(({ site_domain, site_owner_id, created_at, ...row }) => ({
    ...row,
    created_at: iso(created_at) as string,
    sites:
      site_domain != null
        ? {
            domain: visibleDomain(
              site_domain,
              site_owner_id,
              userId,
              viewer,
              unlockedIds.has(row.site_id)
            ),
          }
        : null,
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
 * joined site's owner_id. Read-only. A ledger entry's site domain
 * follows the site-detail rule (owner / non-banned admin / active
 * unlock, otherwise masked); pending earnings are the owner's own
 * sites, so their real domain is correct. `viewer` only adds
 * non-banned-admin sight; omitting it is the safe default.
 */
export async function dbWallet(
  userId: string,
  viewer?: { role: string; isBanned: boolean }
): Promise<WalletData> {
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
        site_owner_id: sites.ownerId,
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

  const unlockedIds = await dbUnlockedSiteIds(
    userId,
    entries.flatMap((e) => (e.related_site_id ? [e.related_site_id] : []))
  );
  return {
    entries: entries.map(({ site_domain, site_owner_id, created_at, ...row }) => ({
      ...row,
      created_at: iso(created_at) as string,
      sites:
        site_domain != null
          ? {
              domain: visibleDomain(
                site_domain,
                site_owner_id,
                userId,
                viewer,
                row.related_site_id !== null && unlockedIds.has(row.related_site_id)
              ),
            }
          : null,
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
    // numeric columns come back as strings from pg; the page expects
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

export interface DashboardBrowseFilters {
  niche?: string;
  daMin?: number;
  daMax?: number;
  drMin?: number;
  drMax?: number;
  sort?: BrowseSort;
  priceMax?: number;
  linkType?: string;
  exchangeOnly?: boolean;
  page?: number;
  pageSize?: number;
}

export interface DashboardBrowseSite {
  id: string;
  owner_id: string;
  /** Real domain only for owner / non-banned admin / active unlock. */
  domain: string;
  niche: string;
  da: number | null;
  dr: number | null;
  dr_verified: number | null;
  organic_traffic: number | null;
  price_amount: number | null;
  link_type: string;
  accepts_exchange: boolean;
  accepts_paid: boolean;
  is_featured: boolean;
  created_at: string | null;
}

export interface DashboardBrowseData {
  sites: DashboardBrowseSite[];
  totalCount: number;
  nicheCounts: Map<string, number>;
  tierByOwner: Map<string, string | null>;
  /** Always "Verified Seller" — the real seller name is never selected. */
  nameByOwner: Map<string, string | null>;
  ratingByOwner: Map<string, { avg: number; count: number }>;
  /** Ids whose real domain is in `sites` (owner / admin / active unlock). */
  visibleIds: Set<string>;
}

/**
 * Dashboard browse list (Batch B part 1): approved listings only, the
 * same filters / featured-then-DA order / page size the page always
 * used, plus niche counts and the seller tier + rating bylines.
 * Masking is decided here, on the server, so the client selector's
 * payload only ever contains a real domain the viewer may see; the
 * seller query selects id + tier only, never a name or avatar.
 */
export async function dbDashboardBrowse(
  viewer: DashboardViewer,
  filters: DashboardBrowseFilters = {}
): Promise<DashboardBrowseData> {
  const pageSize = Math.min(100, Math.max(1, filters.pageSize ?? 12));
  const page = Math.max(1, filters.page ?? 1);
  const conditions: SQL[] = [eq(sites.status, "approved")];
  if (filters.niche) conditions.push(eq(sites.niche, filters.niche));
  // Same clamping and verified-DR rule as public browse (Batch N parity):
  // no NaN or out-of-scale metric reaches SQL, DR uses the Ahrefs value
  // when we have one.
  const daMin = clampFilterNumber(filters.daMin, METRIC_MIN, METRIC_MAX);
  const daMax = clampFilterNumber(filters.daMax, METRIC_MIN, METRIC_MAX);
  const drMin = clampFilterNumber(filters.drMin, METRIC_MIN, METRIC_MAX);
  const drMax = clampFilterNumber(filters.drMax, METRIC_MIN, METRIC_MAX);
  const priceMax = clampFilterNumber(filters.priceMax, 0, PRICE_FILTER_MAX);
  if (daMin !== undefined) conditions.push(gte(sites.da, daMin));
  if (daMax !== undefined) conditions.push(lte(sites.da, daMax));
  if (drMin !== undefined) conditions.push(gte(effectiveDr(), drMin));
  if (drMax !== undefined) conditions.push(lte(effectiveDr(), drMax));
  if (priceMax !== undefined) conditions.push(lte(sites.priceAmount, priceMax));
  if (filters.linkType === "dofollow" || filters.linkType === "nofollow") {
    conditions.push(eq(sites.linkType, filters.linkType));
  } else if (filters.linkType) {
    // Not a link_type enum value: no listing can match, as before.
    conditions.push(sql`false`);
  }
  if (filters.exchangeOnly) conditions.push(eq(sites.acceptsExchange, true));
  const where = and(...conditions);

  const db = getDb();
  const [rows, totals, counts] = await Promise.all([
    db
      .select({
        id: sites.id,
        owner_id: sites.ownerId,
        domain: sites.domain,
        niche: sites.niche,
        da: sites.da,
        dr: sites.dr,
        dr_verified: sites.drVerified,
        organic_traffic: sites.organicTraffic,
        price_amount: sites.priceAmount,
        link_type: sites.linkType,
        accepts_exchange: sites.acceptsExchange,
        accepts_paid: sites.acceptsPaid,
        is_featured: sites.isFeatured,
        created_at: sites.createdAt,
      })
      .from(sites)
      .where(where)
      .orderBy(...browseSortOrder(filters.sort))
      .limit(pageSize)
      .offset((page - 1) * pageSize),
    db.select({ n: count() }).from(sites).where(where),
    dbApprovedListingCounts(),
  ]);

  const ownerIds = [...new Set(rows.map((r) => r.owner_id))];
  const [sellerRows, ratingRows, unlockedIds] = await Promise.all([
    ownerIds.length
      ? db
          .select({ id: profiles.id, seller_tier: profiles.sellerTier })
          .from(profiles)
          .where(inArray(profiles.id, ownerIds))
      : Promise.resolve([]),
    ownerIds.length
      ? db
          .select({ revieweeId: reviews.revieweeId, avgRating: avg(reviews.rating), n: count() })
          .from(reviews)
          .where(inArray(reviews.revieweeId, ownerIds))
          .groupBy(reviews.revieweeId)
      : Promise.resolve([]),
    dbUnlockedSiteIds(viewer.id, rows.map((r) => r.id)),
  ]);

  const visibleIds = new Set<string>();
  const siteRows = rows.map((r) => {
    const canSee =
      unlockedIds.has(r.id) || r.owner_id === viewer.id || isNonBannedAdmin(viewer);
    if (canSee) visibleIds.add(r.id);
    return {
      ...r,
      domain: (canSee ? r.domain : maskDomain(r.domain)) ?? "****",
      created_at: iso(r.created_at),
    };
  });

  return {
    sites: siteRows,
    totalCount: Number(totals[0]?.n ?? 0),
    nicheCounts: counts.nicheCounts,
    tierByOwner: new Map(sellerRows.map((p) => [p.id, p.seller_tier])),
    nameByOwner: new Map(sellerRows.map((p) => [p.id, "Verified Seller"])),
    ratingByOwner: new Map(
      ratingRows.map((r) => [r.revieweeId, { avg: Number(r.avgRating ?? 0), count: Number(r.n) }])
    ),
    visibleIds,
  };
}

export interface DashboardWatchlistEntry {
  site_id: string;
  created_at: string;
  /** Null when the listing is gone or not visible to this viewer. */
  site: {
    id: string;
    owner_id: string;
    /** Real domain only for owner / non-banned admin / active unlock. */
    domain: string;
    niche: string;
    da: number | null;
    dr: number | null;
    organic_traffic: number | null;
    price_amount: number | null;
    status: string;
  } | null;
}

/**
 * The caller's own watchlist, newest first (Batch B part 1; the
 * watchlist write route is Batch A and is not touched here). Watch rows
 * are scoped by user_id; a listing is shown only when approved, the
 * viewer's own, or viewed by a non-banned admin (the site-detail row
 * rule), and its domain follows the same unlock masking. No seller
 * name or avatar is selected.
 */
export async function dbDashboardWatchlist(
  viewer: DashboardViewer
): Promise<DashboardWatchlistEntry[]> {
  const db = getDb();
  const watched = await db
    .select({ site_id: watchlists.siteId, created_at: watchlists.createdAt })
    .from(watchlists)
    .where(eq(watchlists.userId, viewer.id))
    .orderBy(desc(watchlists.createdAt));
  if (!watched.length) return [];

  const watchedIds = [...new Set(watched.map((w) => w.site_id))];
  const rowVisibility = isNonBannedAdmin(viewer)
    ? undefined
    : or(eq(sites.status, "approved"), eq(sites.ownerId, viewer.id));
  const [siteRows, unlockedIds] = await Promise.all([
    db
      .select({
        id: sites.id,
        owner_id: sites.ownerId,
        domain: sites.domain,
        niche: sites.niche,
        da: sites.da,
        dr: sites.dr,
        organic_traffic: sites.organicTraffic,
        price_amount: sites.priceAmount,
        status: sites.status,
      })
      .from(sites)
      .where(rowVisibility ? and(inArray(sites.id, watchedIds), rowVisibility) : inArray(sites.id, watchedIds)),
    dbUnlockedSiteIds(viewer.id, watchedIds),
  ]);

  const byId = new Map(
    siteRows.map((s) => [
      s.id,
      {
        ...s,
        domain:
          visibleDomain(s.domain, s.owner_id, viewer.id, viewer, unlockedIds.has(s.id)) ?? "****",
      },
    ])
  );
  return watched.map((w) => ({
    site_id: w.site_id,
    created_at: iso(w.created_at) as string,
    site: byId.get(w.site_id) ?? null,
  }));
}

export interface DashboardReferrals {
  referral_code: string | null;
  credits: { id: string; amount: number; created_at: string; order_id: string }[];
}

/** The caller's own referral code + credits (referrer_id = caller). */
export async function dbDashboardReferrals(userId: string): Promise<DashboardReferrals> {
  const db = getDb();
  const [profileRows, credits] = await Promise.all([
    db
      .select({ referral_code: profiles.referralCode })
      .from(profiles)
      .where(eq(profiles.id, userId))
      .limit(1),
    db
      .select({
        id: referralCredits.id,
        amount: referralCredits.amount,
        created_at: referralCredits.createdAt,
        order_id: referralCredits.orderId,
      })
      .from(referralCredits)
      .where(eq(referralCredits.referrerId, userId))
      .orderBy(desc(referralCredits.createdAt)),
  ]);
  return {
    referral_code: profileRows[0]?.referral_code ?? null,
    credits: credits.map((c) => ({ ...c, created_at: iso(c.created_at) as string })),
  };
}
