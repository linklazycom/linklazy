import { asc, count, desc, eq, inArray } from "drizzle-orm";
import { getDb } from "../client";
import {
  caseStudies,
  coupons,
  disputes,
  orders,
  profiles,
  sites,
  siteSettings,
  siteVerifications,
  testimonials,
  walletBonuses,
} from "../schema";
import { isUuid } from "./site-detail";

/**
 * Admin content / sites / users / settings page reads on AdminBolt
 * PostgreSQL (Batch D part 2).
 *
 * There is no RLS in front of these queries, so the admin rule is
 * explicit in every entry point: the viewer must be a signed-in admin
 * (role from PG profiles via getGuardUser()) who is neither banned nor
 * suspended. That is stricter than lib/require-admin.ts and the admin
 * layout, which refuse banned admins but not suspended ones. Anything
 * ineligible, malformed or missing returns null, so callers answer
 * nothing / 404 without revealing whether a row exists.
 *
 * Admins may see real seller names and real domains here — "Verified
 * Seller" masking is a public/dashboard rule, not an admin one — but
 * every payload is still built field by field from an explicit
 * allowlist, never selected with `*` and never spread from a row. In
 * particular the site-verification token, site admin_notes /
 * rejection_reason / commission-adjacent columns the detail page never
 * displayed, and every site_settings key outside the fixed lists below
 * are never even selected. signup_open is deliberately NOT read here:
 * the SiteToggles switches keep their own Batch C endpoint
 * (/api/admin/site-toggles), where a missing row fails safe to signup
 * CLOSED, and nothing in this module can open signup.
 *
 * Field names stay snake_case to match the rows the pages already
 * consumed. Writes keep their existing admin API routes and payloads.
 * Callers lazy-import this module so the pg driver stays out of their
 * static bundle, matching the Batch B/C migrated reads. There is no
 * legacy fallback: production flags are on, DATABASE_URL is required.
 */

/** The slice of getGuardUser() this module needs. */
export interface AdminViewer {
  id: string;
  role: string;
  isBanned: boolean;
  isSuspended: boolean;
}

/**
 * A viewer who may read admin pages at all, or null. Guard ids are
 * UUIDs in PG mode; anything else can only be a broken session, and
 * must not reach a uuid column as a query error.
 */
function eligibleAdmin(viewer: AdminViewer): AdminViewer | null {
  if (!isUuid(viewer.id) || viewer.role !== "admin" || viewer.isBanned || viewer.isSuspended) {
    return null;
  }
  return viewer;
}

/** Drizzle returns numeric columns as strings; the pages expect numbers. */
function num(value: string | number | null): number | null {
  if (value === null) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/** Case-study list for /admin/case-studies, newest first (drafts included). */
export async function dbAdminCaseStudies(viewer: AdminViewer) {
  if (!eligibleAdmin(viewer)) return null;
  const rows = await getDb()
    .select({
      id: caseStudies.id,
      slug: caseStudies.slug,
      title: caseStudies.title,
      published: caseStudies.published,
      createdAt: caseStudies.createdAt,
    })
    .from(caseStudies)
    .orderBy(desc(caseStudies.createdAt));
  return rows.map((r) => ({
    id: r.id,
    slug: r.slug,
    title: r.title,
    published: r.published,
    created_at: r.createdAt.toISOString(),
  }));
}

/** One case study for the edit form, or null (missing / malformed id). */
export async function dbAdminCaseStudy(viewer: AdminViewer, id: string) {
  if (!eligibleAdmin(viewer) || !isUuid(id)) return null;
  const rows = await getDb()
    .select({
      id: caseStudies.id,
      slug: caseStudies.slug,
      title: caseStudies.title,
      summary: caseStudies.summary,
      content: caseStudies.content,
      metricBefore: caseStudies.metricBefore,
      metricAfter: caseStudies.metricAfter,
      published: caseStudies.published,
    })
    .from(caseStudies)
    .where(eq(caseStudies.id, id))
    .limit(1);
  const r = rows[0];
  if (!r) return null;
  return {
    id: r.id,
    slug: r.slug,
    title: r.title,
    summary: r.summary,
    content: r.content,
    metric_before: r.metricBefore,
    metric_after: r.metricAfter,
    published: r.published,
  };
}

/** Coupon list for /admin/coupons, newest first. */
export async function dbAdminCoupons(viewer: AdminViewer) {
  if (!eligibleAdmin(viewer)) return null;
  const rows = await getDb()
    .select({
      id: coupons.id,
      code: coupons.code,
      discountType: coupons.discountType,
      discountValue: coupons.discountValue,
      appliesTo: coupons.appliesTo,
      maxRedemptions: coupons.maxRedemptions,
      redemptionCount: coupons.redemptionCount,
      active: coupons.active,
      expiresAt: coupons.expiresAt,
      createdAt: coupons.createdAt,
    })
    .from(coupons)
    .orderBy(desc(coupons.createdAt));
  return rows.map((r) => ({
    id: r.id,
    code: r.code,
    discount_type: r.discountType,
    discount_value: num(r.discountValue) ?? 0,
    applies_to: r.appliesTo,
    max_redemptions: r.maxRedemptions,
    redemption_count: r.redemptionCount,
    active: r.active,
    expires_at: r.expiresAt?.toISOString() ?? null,
    created_at: r.createdAt.toISOString(),
  }));
}

/**
 * Last 100 wallet bonuses for /admin/deposit-bonus, newest first, with
 * the recipient's real name (admin-only page). Bonus settings keep
 * coming from lib/deposit-bonus-server.ts, unchanged.
 */
export async function dbAdminDepositBonuses(viewer: AdminViewer) {
  if (!eligibleAdmin(viewer)) return null;
  const db = getDb();
  const rows = await db
    .select({
      id: walletBonuses.id,
      userId: walletBonuses.userId,
      topupAmount: walletBonuses.topupAmount,
      bonusAmount: walletBonuses.bonusAmount,
      remaining: walletBonuses.remaining,
      status: walletBonuses.status,
      provider: walletBonuses.provider,
      createdAt: walletBonuses.createdAt,
      clawedBackAmount: walletBonuses.clawedBackAmount,
    })
    .from(walletBonuses)
    .orderBy(desc(walletBonuses.createdAt))
    .limit(100);

  const ids = Array.from(new Set(rows.map((r) => r.userId)));
  const users = ids.length
    ? await db
        .select({ id: profiles.id, fullName: profiles.fullName })
        .from(profiles)
        .where(inArray(profiles.id, ids))
    : [];
  const names = new Map(users.map((u) => [u.id, u.fullName]));

  return rows.map((r) => ({
    id: r.id,
    user_id: r.userId,
    user_name: names.get(r.userId) ?? null,
    topup_amount: num(r.topupAmount) ?? 0,
    bonus_amount: num(r.bonusAmount) ?? 0,
    remaining: num(r.remaining) ?? 0,
    status: r.status,
    provider: r.provider,
    created_at: r.createdAt.toISOString(),
    clawed_back_amount: num(r.clawedBackAmount),
  }));
}

/** Testimonials for /admin/testimonials, in the page's original order. */
export async function dbAdminTestimonials(viewer: AdminViewer) {
  if (!eligibleAdmin(viewer)) return null;
  const rows = await getDb()
    .select({
      id: testimonials.id,
      authorName: testimonials.authorName,
      authorRole: testimonials.authorRole,
      authorSite: testimonials.authorSite,
      quote: testimonials.quote,
      sourceNote: testimonials.sourceNote,
      consentConfirmed: testimonials.consentConfirmed,
      isPublished: testimonials.isPublished,
      sortOrder: testimonials.sortOrder,
    })
    .from(testimonials)
    .orderBy(desc(testimonials.isPublished), asc(testimonials.sortOrder), desc(testimonials.createdAt))
    .limit(200);
  return rows.map((r) => ({
    id: r.id,
    author_name: r.authorName,
    author_role: r.authorRole,
    author_site: r.authorSite,
    quote: r.quote,
    source_note: r.sourceNote,
    consent_confirmed: r.consentConfirmed,
    is_published: r.isPublished,
    sort_order: r.sortOrder,
  }));
}

/**
 * The exact keys /admin/settings edits — the simple string fields plus
 * nav/footer links. Fixed here on the server, never taken from the
 * client, so this cannot become a settings proxy; the three site
 * toggles (maintenance_mode / signup_open / order_chat_enabled) are
 * not in the list and keep their Batch C endpoint.
 */
const SETTINGS_PAGE_KEYS = [
  "bdt_per_usd",
  "contact_email",
  "ga_measurement_id",
  "ga4_property_id",
  "gsc_verification_code",
  "gsc_site_url",
  "bing_verification_code",
  "pinterest_verification_code",
  "yandex_verification_code",
  "trust_starting_order_count",
  "trust_starting_resolved_disputes_count",
  "nav_links",
  "footer_links",
] as const;

export async function dbAdminSettingsPage(viewer: AdminViewer) {
  if (!eligibleAdmin(viewer)) return null;
  const rows = await getDb()
    .select({ key: siteSettings.key, value: siteSettings.value })
    .from(siteSettings)
    .where(inArray(siteSettings.key, [...SETTINGS_PAGE_KEYS]));
  return { settings: rows.map((r) => ({ key: r.key, value: r.value })) };
}

/**
 * The ads kill switch for /admin/ads. A missing or non-string row is
 * "off", matching lib/site-settings.ts; any stored string is returned
 * as-is, exactly what the page read before (the public ad slot treats
 * anything other than "off" as on, so normalising an unknown value to
 * "off" here would misreport the live state).
 */
export async function dbAdminAdsAudience(viewer: AdminViewer) {
  if (!eligibleAdmin(viewer)) return null;
  const rows = await getDb()
    .select({ value: siteSettings.value })
    .from(siteSettings)
    .where(eq(siteSettings.key, "ads_enabled"))
    .limit(1);
  const value = rows[0]?.value;
  return { audience: typeof value === "string" && value ? value : "off" };
}

/**
 * One listing for /admin/sites/[id]: only the fields the page displays
 * or edits (the old client read selected `*`), the current owner's
 * name/role, and the latest verification challenge's method/status —
 * never its token. Verification is reported as stored; nothing here
 * claims an admin-assigned or bulk-imported listing was
 * ownership-verified beyond that row.
 */
export async function dbAdminSiteDetail(viewer: AdminViewer, id: string) {
  if (!eligibleAdmin(viewer) || !isUuid(id)) return null;
  const db = getDb();
  const rows = await db
    .select({
      id: sites.id,
      url: sites.url,
      domain: sites.domain,
      niche: sites.niche,
      language: sites.language,
      status: sites.status,
      da: sites.da,
      pa: sites.pa,
      dr: sites.dr,
      drVerified: sites.drVerified,
      drVerifiedAt: sites.drVerifiedAt,
      drCheckStatus: sites.drCheckStatus,
      organicTraffic: sites.organicTraffic,
      referringDomains: sites.referringDomains,
      totalBacklinks: sites.totalBacklinks,
      indexedPages: sites.indexedPages,
      postCount: sites.postCount,
      spamScore: sites.spamScore,
      acceptsExchange: sites.acceptsExchange,
      acceptsPaid: sites.acceptsPaid,
      priceAmount: sites.priceAmount,
      linkType: sites.linkType,
      placement: sites.placement,
      turnaroundHours: sites.turnaroundHours,
      guidelines: sites.guidelines,
      ownerId: sites.ownerId,
      isFeatured: sites.isFeatured,
    })
    .from(sites)
    .where(eq(sites.id, id))
    .limit(1);
  const s = rows[0];
  if (!s) return null;

  const [ownerRows, verificationRows] = await Promise.all([
    db
      .select({ id: profiles.id, fullName: profiles.fullName, role: profiles.role })
      .from(profiles)
      .where(eq(profiles.id, s.ownerId))
      .limit(1),
    db
      .select({
        method: siteVerifications.method,
        status: siteVerifications.status,
        verifiedAt: siteVerifications.verifiedAt,
      })
      .from(siteVerifications)
      .where(eq(siteVerifications.siteId, id))
      .orderBy(desc(siteVerifications.createdAt))
      .limit(1),
  ]);
  const owner = ownerRows[0];
  const verification = verificationRows[0];

  return {
    site: {
      id: s.id,
      url: s.url,
      domain: s.domain ?? "",
      niche: s.niche,
      language: s.language,
      status: s.status,
      da: s.da,
      pa: s.pa,
      dr: s.dr,
      dr_verified: s.drVerified,
      dr_verified_at: s.drVerifiedAt?.toISOString() ?? null,
      dr_check_status: s.drCheckStatus,
      organic_traffic: s.organicTraffic,
      referring_domains: s.referringDomains,
      total_backlinks: s.totalBacklinks,
      indexed_pages: s.indexedPages,
      post_count: s.postCount,
      spam_score: num(s.spamScore),
      accepts_exchange: s.acceptsExchange,
      accepts_paid: s.acceptsPaid,
      price_amount: s.priceAmount,
      link_type: s.linkType,
      placement: s.placement,
      turnaround_hours: s.turnaroundHours,
      guidelines: s.guidelines,
      owner_id: s.ownerId,
      is_featured: s.isFeatured,
    },
    owner: owner ? { id: owner.id, full_name: owner.fullName, email: null, role: owner.role } : null,
    verification: verification
      ? {
          method: verification.method,
          status: verification.status,
          verified_at: verification.verifiedAt?.toISOString() ?? null,
        }
      : null,
  };
}

/**
 * Fraud signals for /admin/users — an explicit port of the old
 * `fraud_signals` view, which is not in the Drizzle schema: a profile
 * is listed when it has >= 2 disputes or >= 3 sites of which at least
 * half were rejected. The view grouped disputes by
 * COALESCE(buyer_id, seller_id); buyer_id is NOT NULL, so that is the
 * buyer, and this keeps that behaviour rather than silently changing
 * who gets flagged. Only the four fields the page uses are returned
 * (the view also exposed name/role/flag state, which the users list
 * already has from /api/admin/users).
 */
export async function dbAdminFraudSignals(viewer: AdminViewer) {
  if (!eligibleAdmin(viewer)) return null;
  const db = getDb();
  const [disputeRows, siteRows, rejectedRows] = await Promise.all([
    db
      .select({ userId: orders.buyerId, n: count() })
      .from(disputes)
      .innerJoin(orders, eq(orders.id, disputes.orderId))
      .groupBy(orders.buyerId),
    db.select({ userId: sites.ownerId, n: count() }).from(sites).groupBy(sites.ownerId),
    db
      .select({ userId: sites.ownerId, n: count() })
      .from(sites)
      .where(eq(sites.status, "rejected"))
      .groupBy(sites.ownerId),
  ]);

  const disputeCounts = new Map(disputeRows.map((r) => [r.userId, Number(r.n)]));
  const siteCounts = new Map(siteRows.map((r) => [r.userId, Number(r.n)]));
  const rejectedCounts = new Map(rejectedRows.map((r) => [r.userId, Number(r.n)]));

  const candidates = Array.from(new Set([...disputeCounts.keys(), ...siteCounts.keys()])).filter((id) => {
    const disputeCount = disputeCounts.get(id) ?? 0;
    const totalSites = siteCounts.get(id) ?? 0;
    const rejectedCount = rejectedCounts.get(id) ?? 0;
    return disputeCount >= 2 || (totalSites >= 3 && rejectedCount / totalSites >= 0.5);
  });
  if (!candidates.length) return { signals: [] };

  // The view was anchored on profiles, so an id without a profile row
  // (deleted account, orphaned order) is not listed.
  const existing = await db
    .select({ id: profiles.id })
    .from(profiles)
    .where(inArray(profiles.id, candidates));

  return {
    signals: existing.map((p) => ({
      user_id: p.id,
      dispute_count: disputeCounts.get(p.id) ?? 0,
      rejected_site_count: rejectedCounts.get(p.id) ?? 0,
      total_sites: siteCounts.get(p.id) ?? 0,
    })),
  };
}
