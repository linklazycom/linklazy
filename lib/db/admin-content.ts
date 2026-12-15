import { and, asc, count, desc, eq, ilike, or, type SQL } from "drizzle-orm";
import { getDb } from "./client";
import {
  adSlots,
  adminLogs,
  caseStudies,
  emailCampaigns,
  profiles,
  sites,
  siteSettings,
  testimonials,
} from "./schema";
import type { Tx } from "./money/wallet";
import { isValidPlacementPriceBdt, MIN_PLACEMENT_PRICE_USD } from "@/lib/pricing";
import { validateTestimonial, type TestimonialInput } from "@/lib/growth/testimonials";
import type { SiteSubmissionInput } from "@/lib/validators/site";

/**
 * Admin content / sites / ads / settings on AdminBolt PostgreSQL
 * (Batch D part 4). Server-only: routes lazy-import this module, so the
 * pg driver never loads at route-module import time.
 *
 * There is no row-level security on this connection, so every admin
 * entry point re-checks the actor against PG `profiles` itself: role
 * must still be admin and the account must be neither banned nor
 * suspended. Writes do that check inside the transaction with the
 * profile row locked (stricter than lib/db/money/wallet.ts
 * requireAdminTx, which checks role only), and any admin_logs row the
 * old code wrote is written in that same transaction. Field sets are
 * explicit allowlists — no caller-supplied column names, no generic
 * table/setting proxy. Return shapes mirror the old snake_case rows
 * (ISO dates) so the admin UI is untouched.
 */

export class ContentError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

const iso = (d: Date | null) => d?.toISOString() ?? null;

/** Role + ban/suspension re-check, profile row locked for the write tx. */
async function requireAdminContentTx(tx: Tx, adminId: string): Promise<void> {
  const [row] = await tx
    .select({ role: profiles.role, isBanned: profiles.isBanned, isSuspended: profiles.isSuspended })
    .from(profiles)
    .where(eq(profiles.id, adminId))
    .for("update");
  if (!row || row.role !== "admin" || row.isBanned || row.isSuspended) {
    throw new ContentError("Forbidden", 403);
  }
}

/** Same check for reads and for routes whose work is outside the DB. */
export async function assertAdminPg(adminId: string): Promise<void> {
  const [row] = await getDb()
    .select({ role: profiles.role, isBanned: profiles.isBanned, isSuspended: profiles.isSuspended })
    .from(profiles)
    .where(eq(profiles.id, adminId))
    .limit(1);
  if (!row || row.role !== "admin" || row.isBanned || row.isSuspended) {
    throw new ContentError("Forbidden", 403);
  }
}

async function logTx(
  tx: Tx,
  adminId: string,
  action: string,
  targetTable: string,
  targetId: string | null,
  metadata: unknown
): Promise<void> {
  await tx.insert(adminLogs).values({ adminId, action, targetTable, targetId, metadata });
}

async function bdtPerUsdTx(tx: Tx): Promise<number> {
  const [row] = await tx
    .select({ value: siteSettings.value })
    .from(siteSettings)
    .where(eq(siteSettings.key, "bdt_per_usd"))
    .limit(1);
  const rate = Number(row?.value ?? 125);
  return Number.isFinite(rate) && rate > 0 ? rate : 125;
}

/** $25 paid-placement floor at the live PG rate, as in Batch C. */
async function assertPaidFloorTx(tx: Tx, acceptsPaid: boolean, priceAmount: number | null | undefined) {
  if (acceptsPaid && !isValidPlacementPriceBdt(priceAmount, await bdtPerUsdTx(tx))) {
    throw new ContentError(`Paid placements must be priced at least $${MIN_PLACEMENT_PRICE_USD}.`);
  }
}

async function upsertSettingTx(tx: Tx, adminId: string, key: string, value: unknown) {
  await tx
    .insert(siteSettings)
    .values({ key, value, updatedBy: adminId, updatedAt: new Date() })
    .onConflictDoUpdate({
      target: siteSettings.key,
      set: { value, updatedBy: adminId, updatedAt: new Date() },
    });
}

/* ---------------------------------- ads --------------------------------- */

/** The only placements the UI renders or the admin form offers. */
export const AD_PLACEMENTS = [
  "browse_top",
  "browse_sidebar",
  "site_detail_bottom",
  "dashboard_sidebar",
  "homepage_below_hero",
] as const;
export type AdPlacement = (typeof AD_PLACEMENTS)[number];

export interface AdInput {
  placement: AdPlacement;
  kind: "image_link" | "html";
  image_url?: string;
  link_url?: string;
  html_code?: string;
  alt_text?: string;
  active: boolean;
  sort_order: number;
}

type AdRow = typeof adSlots.$inferSelect;
const shapeAd = (r: AdRow) => ({
  id: r.id,
  placement: r.placement,
  kind: r.kind,
  image_url: r.imageUrl,
  link_url: r.linkUrl,
  html_code: r.htmlCode,
  alt_text: r.altText,
  active: r.active,
  sort_order: r.sortOrder,
  created_at: iso(r.createdAt),
  updated_at: iso(r.updatedAt),
});

export async function listAdsPg(adminId: string) {
  await assertAdminPg(adminId);
  const rows = await getDb()
    .select()
    .from(adSlots)
    .orderBy(asc(adSlots.placement), asc(adSlots.sortOrder));
  return rows.map(shapeAd);
}

export async function createAdPg(adminId: string, d: AdInput): Promise<void> {
  await getDb().transaction(async (tx) => {
    await requireAdminContentTx(tx, adminId);
    await tx.insert(adSlots).values({
      placement: d.placement,
      kind: d.kind,
      imageUrl: d.image_url ?? null,
      linkUrl: d.link_url ?? null,
      htmlCode: d.html_code ?? null,
      altText: d.alt_text ?? null,
      active: d.active,
      sortOrder: d.sort_order,
    });
  });
}

export interface AdPatch {
  placement?: AdPlacement;
  kind?: "image_link" | "html";
  image_url?: string | null;
  link_url?: string | null;
  html_code?: string | null;
  alt_text?: string | null;
  active?: boolean;
  sort_order?: number;
}

export async function patchAdPg(adminId: string, id: string, d: AdPatch): Promise<void> {
  await getDb().transaction(async (tx) => {
    await requireAdminContentTx(tx, adminId);
    const [before] = await tx.select().from(adSlots).where(eq(adSlots.id, id)).for("update");
    if (!before) throw new ContentError("Ad slot not found", 404);
    // The merged creative must still be renderable: an image_link needs
    // an image, an html slot needs code (the old PATCH checked neither).
    const kind = d.kind ?? before.kind;
    const imageUrl = d.image_url !== undefined ? d.image_url : before.imageUrl;
    const htmlCode = d.html_code !== undefined ? d.html_code : before.htmlCode;
    if (kind === "image_link" ? !imageUrl : !htmlCode) {
      throw new ContentError("image_link needs image_url; html needs html_code");
    }
    await tx
      .update(adSlots)
      .set({
        ...(d.placement !== undefined ? { placement: d.placement } : {}),
        ...(d.kind !== undefined ? { kind: d.kind } : {}),
        ...(d.image_url !== undefined ? { imageUrl: d.image_url } : {}),
        ...(d.link_url !== undefined ? { linkUrl: d.link_url } : {}),
        ...(d.html_code !== undefined ? { htmlCode: d.html_code } : {}),
        ...(d.alt_text !== undefined ? { altText: d.alt_text } : {}),
        ...(d.active !== undefined ? { active: d.active } : {}),
        ...(d.sort_order !== undefined ? { sortOrder: d.sort_order } : {}),
        updatedAt: new Date(),
      })
      .where(eq(adSlots.id, id));
  });
}

export async function deleteAdPg(adminId: string, id: string): Promise<void> {
  await getDb().transaction(async (tx) => {
    await requireAdminContentTx(tx, adminId);
    await tx.delete(adSlots).where(eq(adSlots.id, id));
  });
}

/**
 * Public ad read: known placement only, global kill switch must not be
 * "off" (missing row = off, as before), active slots only, and only the
 * fields the renderer needs leave the database.
 */
export async function getPublicAdPg(placement: string) {
  if (!(AD_PLACEMENTS as readonly string[]).includes(placement)) return null;
  const db = getDb();
  const [setting] = await db
    .select({ value: siteSettings.value })
    .from(siteSettings)
    .where(eq(siteSettings.key, "ads_enabled"))
    .limit(1);
  if (((setting?.value as string | undefined) ?? "off") === "off") return null;
  const [slot] = await db
    .select({
      id: adSlots.id,
      placement: adSlots.placement,
      kind: adSlots.kind,
      image_url: adSlots.imageUrl,
      link_url: adSlots.linkUrl,
      html_code: adSlots.htmlCode,
      alt_text: adSlots.altText,
    })
    .from(adSlots)
    .where(and(eq(adSlots.placement, placement), eq(adSlots.active, true)))
    .orderBy(asc(adSlots.sortOrder))
    .limit(1);
  return slot ?? null;
}

/* ------------------------------- campaigns ------------------------------ */

export async function listCampaignsPg(adminId: string) {
  await assertAdminPg(adminId);
  const rows = await getDb()
    .select()
    .from(emailCampaigns)
    .orderBy(desc(emailCampaigns.createdAt))
    .limit(50);
  return rows.map((r) => ({
    id: r.id,
    subject: r.subject,
    html_body: r.htmlBody,
    segment_role: r.segmentRole,
    segment_plan: r.segmentPlan,
    status: r.status,
    total_recipients: r.totalRecipients,
    sent_count: r.sentCount,
    failed_count: r.failedCount,
    created_by: r.createdBy,
    created_at: iso(r.createdAt),
    sent_at: iso(r.sentAt),
  }));
}

export async function createCampaignPg(
  adminId: string,
  d: { subject: string; html_body: string; segment_role: string; total: number }
): Promise<string> {
  return getDb().transaction(async (tx) => {
    await requireAdminContentTx(tx, adminId);
    const [row] = await tx
      .insert(emailCampaigns)
      .values({
        subject: d.subject,
        htmlBody: d.html_body,
        segmentRole: d.segment_role,
        status: "sending",
        totalRecipients: d.total,
        createdBy: adminId,
      })
      .returning({ id: emailCampaigns.id });
    return row.id;
  });
}

/** Final counts + admin log in one transaction (after the external sends). */
export async function finishCampaignPg(
  adminId: string,
  id: string,
  d: { subject: string; segment_role: string; sent: number; failed: number; total: number }
): Promise<void> {
  await getDb().transaction(async (tx) => {
    await requireAdminContentTx(tx, adminId);
    await tx
      .update(emailCampaigns)
      .set({
        status: d.failed === d.total ? "failed" : "sent",
        sentCount: d.sent,
        failedCount: d.failed,
        sentAt: new Date(),
      })
      .where(eq(emailCampaigns.id, id));
    await logTx(tx, adminId, "email_campaign_sent", "email_campaigns", id, {
      subject: d.subject,
      segment_role: d.segment_role,
      sent: d.sent,
      failed: d.failed,
      total: d.total,
    });
  });
}

/* ----------------------------- case studies ----------------------------- */

export interface CaseStudyInput {
  slug: string;
  title: string;
  summary: string;
  content: string;
  metric_before?: string;
  metric_after?: string;
  published?: boolean;
}

export async function createCaseStudyPg(adminId: string, d: CaseStudyInput): Promise<void> {
  await getDb().transaction(async (tx) => {
    await requireAdminContentTx(tx, adminId);
    await tx.insert(caseStudies).values({
      slug: d.slug,
      title: d.title,
      summary: d.summary,
      content: d.content,
      metricBefore: d.metric_before ?? null,
      metricAfter: d.metric_after ?? null,
      ...(d.published !== undefined ? { published: d.published } : {}),
    });
  });
}

export async function patchCaseStudyPg(
  adminId: string,
  id: string,
  d: Partial<CaseStudyInput>
): Promise<void> {
  await getDb().transaction(async (tx) => {
    await requireAdminContentTx(tx, adminId);
    const rows = await tx
      .update(caseStudies)
      .set({
        ...(d.slug !== undefined ? { slug: d.slug } : {}),
        ...(d.title !== undefined ? { title: d.title } : {}),
        ...(d.summary !== undefined ? { summary: d.summary } : {}),
        ...(d.content !== undefined ? { content: d.content } : {}),
        ...(d.metric_before !== undefined ? { metricBefore: d.metric_before } : {}),
        ...(d.metric_after !== undefined ? { metricAfter: d.metric_after } : {}),
        ...(d.published !== undefined ? { published: d.published } : {}),
        updatedAt: new Date(),
      })
      .where(eq(caseStudies.id, id))
      .returning({ id: caseStudies.id });
    if (!rows.length) throw new ContentError("Case study not found", 404);
  });
}

export async function deleteCaseStudyPg(adminId: string, id: string): Promise<void> {
  await getDb().transaction(async (tx) => {
    await requireAdminContentTx(tx, adminId);
    await tx.delete(caseStudies).where(eq(caseStudies.id, id));
  });
}

/* ------------------------- settings / bonus / flags ---------------------- */

/** One allowlisted setting (the route owns the key/value allowlist). */
export async function saveSettingPg(adminId: string, key: string, value: unknown): Promise<void> {
  await getDb().transaction(async (tx) => {
    await requireAdminContentTx(tx, adminId);
    await upsertSettingTx(tx, adminId, key, value);
  });
}

export async function saveDepositBonusSettingsPg(
  adminId: string,
  rows: { key: string; value: unknown }[],
  metadata: unknown
): Promise<void> {
  await getDb().transaction(async (tx) => {
    await requireAdminContentTx(tx, adminId);
    for (const row of rows) await upsertSettingTx(tx, adminId, row.key, row.value);
    await logTx(tx, adminId, "deposit_bonus_update", "site_settings", null, metadata);
  });
}

/**
 * Log a deposit-bonus money action. The money move itself is its own
 * row-locked transaction in lib/db/money/topup.ts (Batch C), so the log
 * cannot share it; this re-checks the admin and writes only the log.
 */
export async function logDepositBonusActionPg(
  adminId: string,
  action: string,
  bonusId: string,
  result: unknown
): Promise<void> {
  await getDb().transaction(async (tx) => {
    await requireAdminContentTx(tx, adminId);
    await logTx(tx, adminId, action, "wallet_bonuses", bonusId, { result });
  });
}

export async function saveFeatureTogglePg(
  adminId: string,
  d: { toolId: string; flagKey: string; enabled: boolean }
): Promise<void> {
  await getDb().transaction(async (tx) => {
    await requireAdminContentTx(tx, adminId);
    await upsertSettingTx(tx, adminId, d.flagKey, d.enabled ? "on" : "off");
    await logTx(tx, adminId, "feature_toggle", "site_settings", null, {
      tool: d.toolId,
      key: d.flagKey,
      enabled: d.enabled,
    });
  });
}

/* --------------------------------- sites -------------------------------- */

const INT32_MAX = 2_147_483_647;

/**
 * Bounds the shared submission validator does not set (it only floors
 * most metrics at 0). Admins may correct self-reported metrics, but
 * never verified DR, status, owner, featured or admin notes through
 * these field sets — those have their own routes or none.
 */
function assertSiteBounds(d: Partial<SiteSubmissionInput>): void {
  const bad = (f: string) => {
    throw new ContentError(`${f} is out of range.`);
  };
  if (d.url !== undefined && d.url.length > 2048) bad("url");
  if (d.niche !== undefined && d.niche.length > 200) bad("niche");
  if (d.language !== undefined && d.language.length > 35) bad("language");
  for (const f of [
    "organic_traffic",
    "referring_domains",
    "total_backlinks",
    "indexed_pages",
    "post_count",
    "price_amount",
  ] as const) {
    if (d[f] !== undefined && d[f] > INT32_MAX) bad(f);
  }
  if (d.turnaround_hours !== undefined && d.turnaround_hours > 8760) bad("turnaround_hours");
  if (d.access_duration_days !== undefined && d.access_duration_days > 36500) bad("access_duration_days");
}

function siteInsertValues(d: SiteSubmissionInput) {
  return {
    url: d.url,
    niche: d.niche,
    language: d.language,
    da: d.da ?? null,
    pa: d.pa ?? null,
    dr: d.dr ?? null,
    organicTraffic: d.organic_traffic ?? null,
    referringDomains: d.referring_domains ?? null,
    totalBacklinks: d.total_backlinks ?? null,
    indexedPages: d.indexed_pages ?? null,
    postCount: d.post_count ?? null,
    spamScore: d.spam_score === undefined ? null : String(d.spam_score),
    acceptsExchange: d.accepts_exchange,
    acceptsPaid: d.accepts_paid,
    priceAmount: d.price_amount ?? null,
    linkType: d.link_type,
    placement: d.placement,
    turnaroundHours: d.turnaround_hours,
    guidelines: d.guidelines ?? null,
    payPerViewEnabled: d.pay_per_view_enabled,
    viewPrice: d.view_price ?? null,
    accessDurationDays: d.access_duration_days ?? null,
  };
}

type SiteRow = typeof sites.$inferSelect;
const shapeSite = (r: SiteRow) => ({
  id: r.id,
  owner_id: r.ownerId,
  url: r.url,
  domain: r.domain,
  niche: r.niche,
  language: r.language,
  status: r.status,
  da: r.da,
  pa: r.pa,
  dr: r.dr,
  organic_traffic: r.organicTraffic,
  referring_domains: r.referringDomains,
  total_backlinks: r.totalBacklinks,
  indexed_pages: r.indexedPages,
  post_count: r.postCount,
  spam_score: r.spamScore === null ? null : Number(r.spamScore),
  metrics_source: r.metricsSource,
  metrics_updated_at: iso(r.metricsUpdatedAt),
  accepts_exchange: r.acceptsExchange,
  accepts_paid: r.acceptsPaid,
  price_amount: r.priceAmount,
  price_currency: r.priceCurrency,
  link_type: r.linkType,
  placement: r.placement,
  turnaround_hours: r.turnaroundHours,
  guidelines: r.guidelines,
  rejection_reason: r.rejectionReason,
  admin_notes: r.adminNotes,
  created_at: iso(r.createdAt),
  updated_at: iso(r.updatedAt),
  pay_per_view_enabled: r.payPerViewEnabled,
  view_price: r.viewPrice,
  access_duration_days: r.accessDurationDays,
  dr_verified: r.drVerified,
  dr_verified_at: iso(r.drVerifiedAt),
  dr_check_status: r.drCheckStatus,
  is_featured: r.isFeatured,
});

const SITE_STATUSES = ["pending", "approved", "rejected", "suspended"] as const;

export async function listAdminSitesPg(
  adminId: string,
  d: { page: number; pageSize: number; status: string; q: string }
) {
  await assertAdminPg(adminId);
  if (d.status !== "all" && !(SITE_STATUSES as readonly string[]).includes(d.status)) {
    throw new ContentError("Unknown status filter.");
  }
  const where: SQL[] = [];
  if (d.status !== "all") where.push(eq(sites.status, d.status as (typeof SITE_STATUSES)[number]));
  if (d.q) {
    // Escape LIKE wildcards so a search for "%" is a literal search.
    const pattern = `%${d.q.replace(/[\\%_]/g, "\\$&")}%`;
    where.push(or(ilike(sites.domain, pattern), ilike(sites.niche, pattern))!);
  }
  const condition = where.length ? and(...where) : undefined;
  const db = getDb();
  const [[totalRow], rows] = await Promise.all([
    db.select({ n: count() }).from(sites).where(condition),
    db
      .select({
        id: sites.id,
        domain: sites.domain,
        niche: sites.niche,
        status: sites.status,
        da: sites.da,
        dr: sites.dr,
        dr_verified: sites.drVerified,
        dr_check_status: sites.drCheckStatus,
        organic_traffic: sites.organicTraffic,
        owner_id: sites.ownerId,
        createdAt: sites.createdAt,
        is_featured: sites.isFeatured,
        ownerName: profiles.fullName,
      })
      .from(sites)
      .leftJoin(profiles, eq(profiles.id, sites.ownerId))
      .where(condition)
      .orderBy(desc(sites.createdAt))
      .limit(d.pageSize)
      .offset((d.page - 1) * d.pageSize),
  ]);
  return {
    total: Number(totalRow?.n ?? 0),
    sites: rows.map(({ createdAt, ownerName, ...r }) => ({
      ...r,
      created_at: iso(createdAt),
      profiles: { full_name: ownerName },
    })),
  };
}

export async function editSitePg(adminId: string, id: string, d: Partial<SiteSubmissionInput>) {
  assertSiteBounds(d);
  return getDb().transaction(async (tx) => {
    await requireAdminContentTx(tx, adminId);
    const [before] = await tx.select().from(sites).where(eq(sites.id, id)).for("update");
    if (!before) throw new ContentError("Site not found", 404);
    // Floor check on the MERGED row whenever price or paid-acceptance is
    // being changed, so neither field can be used to slip past the other
    // (the old route only checked a submitted price). Unrelated edits to
    // a legacy under-priced listing still save.
    if (d.price_amount !== undefined || d.accepts_paid !== undefined) {
      await assertPaidFloorTx(
        tx,
        d.accepts_paid ?? before.acceptsPaid,
        d.price_amount ?? before.priceAmount
      );
    }
    const v = siteInsertValues({ ...beforeToInput(before), ...d } as SiteSubmissionInput);
    // Only submitted fields are written; the merge above exists just to
    // reuse one field mapping.
    const set: Record<string, unknown> = {};
    const columnOf: Record<string, string> = {
      url: "url", niche: "niche", language: "language", da: "da", pa: "pa", dr: "dr",
      organic_traffic: "organicTraffic", referring_domains: "referringDomains",
      total_backlinks: "totalBacklinks", indexed_pages: "indexedPages", post_count: "postCount",
      spam_score: "spamScore", accepts_exchange: "acceptsExchange", accepts_paid: "acceptsPaid",
      price_amount: "priceAmount", link_type: "linkType", placement: "placement",
      turnaround_hours: "turnaroundHours", guidelines: "guidelines",
      pay_per_view_enabled: "payPerViewEnabled", view_price: "viewPrice",
      access_duration_days: "accessDurationDays",
    };
    for (const [field, column] of Object.entries(columnOf)) {
      if ((d as Record<string, unknown>)[field] !== undefined) {
        set[column] = (v as Record<string, unknown>)[column];
      }
    }
    const [site] = await tx.update(sites).set(set).where(eq(sites.id, id)).returning();
    await logTx(tx, adminId, "site_edited", "sites", id, {
      domain: before.domain,
      fields_changed: Object.keys(d),
    });
    return shapeSite(site);
  });
}

function beforeToInput(r: SiteRow): Partial<SiteSubmissionInput> {
  return {
    url: r.url, niche: r.niche, language: r.language,
    da: r.da ?? undefined, pa: r.pa ?? undefined, dr: r.dr ?? undefined,
    organic_traffic: r.organicTraffic ?? undefined,
    referring_domains: r.referringDomains ?? undefined,
    total_backlinks: r.totalBacklinks ?? undefined,
    indexed_pages: r.indexedPages ?? undefined,
    post_count: r.postCount ?? undefined,
    spam_score: r.spamScore === null ? undefined : Number(r.spamScore),
    accepts_exchange: r.acceptsExchange, accepts_paid: r.acceptsPaid,
    price_amount: r.priceAmount ?? undefined, link_type: r.linkType,
    placement: r.placement, turnaround_hours: r.turnaroundHours,
    guidelines: r.guidelines ?? undefined,
    pay_per_view_enabled: r.payPerViewEnabled,
    view_price: r.viewPrice ?? undefined,
    access_duration_days: r.accessDurationDays ?? undefined,
  };
}

export async function setSiteFeaturedPg(adminId: string, id: string, isFeatured: boolean) {
  await getDb().transaction(async (tx) => {
    await requireAdminContentTx(tx, adminId);
    const rows = await tx
      .update(sites)
      .set({ isFeatured })
      .where(eq(sites.id, id))
      .returning({ id: sites.id });
    if (!rows.length) throw new ContentError("Site not found", 404);
    await logTx(tx, adminId, isFeatured ? "site_featured" : "site_unfeatured", "sites", id, {});
  });
}

export async function getSiteDomainPg(adminId: string, id: string): Promise<string | null> {
  await assertAdminPg(adminId);
  const [row] = await getDb()
    .select({ domain: sites.domain, url: sites.url })
    .from(sites)
    .where(eq(sites.id, id))
    .limit(1);
  return row ? (row.domain ?? row.url) : null;
}

/** Store one trusted DR result (or a failed check). DR is 0-100 or nothing. */
export async function setSiteDrPg(adminId: string, id: string, dr: number | null): Promise<void> {
  if (dr !== null && (!Number.isInteger(dr) || dr < 0 || dr > 100)) {
    throw new ContentError("DR check failed", 502);
  }
  await getDb().transaction(async (tx) => {
    await requireAdminContentTx(tx, adminId);
    await tx
      .update(sites)
      .set(
        dr === null
          ? { drCheckStatus: "failed" }
          : { drVerified: dr, drVerifiedAt: new Date(), drCheckStatus: "ok" }
      )
      .where(eq(sites.id, id));
  });
}

/**
 * Admin-created listing, straight to approved as before.
 *
 * PROVENANCE: the old code then inserted a site_verifications row with
 * method "admin_assigned" / "admin_bulk_import", status verified and
 * verified_at set — but neither value exists in the verification_method
 * enum (meta_tag | html_file | dns_txt | gsc_oauth), and the insert
 * error was never checked, so that row has never actually been saved.
 * This preserves the real data semantics: no ownership-verified row is
 * created here, and none is faked under a real method name. If admins
 * vouching for a listing should count as ownership verification, that
 * needs an enum value and copy that says so, as its own decision.
 */
/**
 * Bulk-import dry run: every check createAdminSitePg makes before its
 * insert (bounds, admin re-check, $25 paid floor at the live rate, owner
 * exists), with no insert and no admin log. Throws the same ContentError
 * the real import would, so the per-row report matches. It cannot see a
 * unique-constraint race after the check — the route's listed-host check
 * covers everything already in the table.
 */
export async function checkAdminSitePg(
  adminId: string,
  ownerId: string,
  d: SiteSubmissionInput
): Promise<void> {
  assertSiteBounds(d);
  await getDb().transaction(async (tx) => {
    await requireAdminContentTx(tx, adminId);
    await assertPaidFloorTx(tx, d.accepts_paid, d.price_amount);
    const [owner] = await tx
      .select({ id: profiles.id })
      .from(profiles)
      .where(eq(profiles.id, ownerId))
      .limit(1);
    if (!owner) throw new ContentError("That account could not be found.");
  });
}

export async function createAdminSitePg(
  adminId: string,
  ownerId: string,
  d: SiteSubmissionInput,
  via?: "bulk_import"
): Promise<string> {
  assertSiteBounds(d);
  return getDb().transaction(async (tx) => {
    await requireAdminContentTx(tx, adminId);
    await assertPaidFloorTx(tx, d.accepts_paid, d.price_amount);
    const [owner] = await tx
      .select({ id: profiles.id, fullName: profiles.fullName })
      .from(profiles)
      .where(eq(profiles.id, ownerId))
      .limit(1);
    if (!owner) throw new ContentError("That account could not be found.");
    let site: { id: string };
    try {
      // Savepoint so a unique-violation can be reported per row without
      // poisoning anything else in this transaction.
      site = await tx.transaction(async (sp) => {
        const [row] = await sp
          .insert(sites)
          .values({ ...siteInsertValues(d), ownerId, status: "approved" })
          .returning({ id: sites.id });
        return row;
      });
    } catch (err) {
      const code = (err as { cause?: { code?: string }; code?: string })?.cause?.code ??
        (err as { code?: string })?.code;
      if (code === "23505") throw new ContentError("This URL is already listed", 409);
      throw err;
    }
    await logTx(tx, adminId, "site_created_and_assigned", "sites", site.id, {
      domain: d.url,
      owner_id: ownerId,
      owner_name: owner.fullName,
      ...(via ? { via } : {}),
    });
    return site.id;
  });
}

export async function reassignSitePg(adminId: string, siteId: string, ownerId: string) {
  await getDb().transaction(async (tx) => {
    await requireAdminContentTx(tx, adminId);
    const [owner] = await tx
      .select({ id: profiles.id, fullName: profiles.fullName })
      .from(profiles)
      .where(eq(profiles.id, ownerId))
      .limit(1);
    if (!owner) throw new ContentError("That account could not be found.");
    const [prev] = await tx
      .select({ ownerId: sites.ownerId, domain: sites.domain })
      .from(sites)
      .where(eq(sites.id, siteId))
      .for("update");
    if (!prev) throw new ContentError("Site not found", 404);
    await tx.update(sites).set({ ownerId }).where(eq(sites.id, siteId));
    await logTx(tx, adminId, "site_reassigned", "sites", siteId, {
      domain: prev.domain,
      from_owner_id: prev.ownerId,
      to_owner_id: ownerId,
      to_owner_name: owner.fullName,
    });
  });
}

/** Every listed domain/url, for bulk-import duplicate detection. */
export async function listedSiteHostsPg(adminId: string) {
  await assertAdminPg(adminId);
  return getDb().select({ domain: sites.domain, url: sites.url }).from(sites);
}

/* ----------------------------- testimonials ----------------------------- */

const testimonialValues = (v: TestimonialInput) => ({
  authorName: v.author_name,
  authorRole: v.author_role,
  authorSite: v.author_site,
  quote: v.quote,
  sourceNote: v.source_note,
  consentConfirmed: v.consent_confirmed,
  isPublished: v.is_published,
  sortOrder: v.sort_order,
});

export async function createTestimonialPg(adminId: string, v: TestimonialInput): Promise<string> {
  return getDb().transaction(async (tx) => {
    await requireAdminContentTx(tx, adminId);
    const [row] = await tx
      .insert(testimonials)
      .values({ ...testimonialValues(v), createdBy: adminId })
      .returning({ id: testimonials.id });
    await logTx(tx, adminId, "testimonial_create", "testimonials", row.id, {
      published: v.is_published,
    });
    return row.id;
  });
}

/**
 * Partial edit merged onto the locked saved row and validated as a
 * whole (publishing re-checks consent), then logged — one transaction,
 * so two admins cannot merge against the same stale row.
 */
export async function patchTestimonialPg(adminId: string, id: string, body: Record<string, unknown>) {
  return getDb().transaction(async (tx) => {
    await requireAdminContentTx(tx, adminId);
    const [r] = await tx.select().from(testimonials).where(eq(testimonials.id, id)).for("update");
    if (!r) throw new ContentError("Not found.", 404);
    const existing = {
      author_name: r.authorName,
      author_role: r.authorRole,
      author_site: r.authorSite,
      quote: r.quote,
      source_note: r.sourceNote,
      consent_confirmed: r.consentConfirmed,
      is_published: r.isPublished,
      sort_order: r.sortOrder,
    };
    const v = validateTestimonial({ ...existing, ...body });
    if (!v.ok) return v;
    await tx
      .update(testimonials)
      .set({ ...testimonialValues(v.value), updatedAt: new Date() })
      .where(eq(testimonials.id, id));
    await logTx(tx, adminId, "testimonial_update", "testimonials", id, {
      published: v.value.is_published,
    });
    return v;
  });
}

export async function deleteTestimonialPg(adminId: string, id: string): Promise<void> {
  await getDb().transaction(async (tx) => {
    await requireAdminContentTx(tx, adminId);
    const rows = await tx
      .delete(testimonials)
      .where(eq(testimonials.id, id))
      .returning({ id: testimonials.id });
    if (!rows.length) throw new ContentError("Not found.", 404);
    await logTx(tx, adminId, "testimonial_delete", "testimonials", id, {});
  });
}
