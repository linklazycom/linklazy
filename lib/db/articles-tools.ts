import { and, asc, count, desc, eq, gte, inArray, isNotNull, isNull, lt, lte, or, sql } from "drizzle-orm";
import { getDb } from "./client";
import { articles, buyerSiteScans, profiles, sites, siteSettings } from "./schema";
import { isUuid } from "./queries/site-detail";
import { listingCategoriesForNiche } from "@/lib/niches";
import type { Tx } from "./money/wallet";

/**
 * Articles / AI-detection settings / niche coverage / public price check
 * on AdminBolt PostgreSQL (Batch E4c). Server-only: pages and routes
 * lazy-import this module, so the pg driver never loads at module import
 * time. There is no legacy fallback.
 *
 * There is no row-level security on this connection, so the admin rule is
 * explicit in every admin entry point and re-checked against PG
 * `profiles` itself (not only the session slice): role must still be
 * admin and the account neither banned nor suspended. Writes do that
 * check inside the transaction with the profile row locked, matching
 * lib/db/admin-content.ts. Field sets are explicit allowlists — no
 * caller-supplied column names, no generic table/setting proxy, and no
 * article row is ever selected with `*`.
 *
 * Blog author/date display is deliberately NOT added anywhere here:
 * author_id is written on create exactly as before (an internal column)
 * and never selected back out.
 */

export class ArticlesError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

/** The slice of getGuardUser() this module needs. */
export interface ArticlesViewer {
  id: string;
  role: string;
  isBanned: boolean;
  isSuspended: boolean;
}

/**
 * PG admin re-check for reads. Guard ids are UUIDs in PG mode; anything
 * else can only be a broken session and must not reach a uuid column as
 * a query error. Returns false (callers answer nothing / 404) rather
 * than throwing, so eligibility never reveals whether a row exists.
 */
async function isAdminPg(viewer: ArticlesViewer): Promise<boolean> {
  if (!isUuid(viewer.id) || viewer.role !== "admin" || viewer.isBanned || viewer.isSuspended) {
    return false;
  }
  const [row] = await getDb()
    .select({ role: profiles.role, isBanned: profiles.isBanned, isSuspended: profiles.isSuspended })
    .from(profiles)
    .where(eq(profiles.id, viewer.id))
    .limit(1);
  return Boolean(row && row.role === "admin" && !row.isBanned && !row.isSuspended);
}

/** Same check inside a write transaction, profile row locked. */
async function requireAdminTx(tx: Tx, adminId: string): Promise<void> {
  if (!isUuid(adminId)) throw new ArticlesError("Forbidden", 403);
  const [row] = await tx
    .select({ role: profiles.role, isBanned: profiles.isBanned, isSuspended: profiles.isSuspended })
    .from(profiles)
    .where(eq(profiles.id, adminId))
    .for("update");
  if (!row || row.role !== "admin" || row.isBanned || row.isSuspended) {
    throw new ArticlesError("Forbidden", 403);
  }
}

/* ------------------------------- articles ------------------------------- */

/** Article list for /admin/articles (drafts included), newest edit first. */
export async function dbAdminArticles(viewer: ArticlesViewer) {
  if (!(await isAdminPg(viewer))) return null;
  const rows = await getDb()
    .select({
      id: articles.id,
      title: articles.title,
      slug: articles.slug,
      status: articles.status,
      targetKeyword: articles.targetKeyword,
      category: articles.category,
    })
    .from(articles)
    .orderBy(desc(articles.updatedAt));
  return rows.map((r) => ({
    id: r.id,
    title: r.title,
    slug: r.slug,
    status: r.status,
    target_keyword: r.targetKeyword,
    category: r.category,
  }));
}

/** One article for the edit form, or null (ineligible / malformed / missing). */
export async function dbAdminArticle(viewer: ArticlesViewer, id: string) {
  if (!isUuid(id) || !(await isAdminPg(viewer))) return null;
  const [r] = await getDb()
    .select({
      id: articles.id,
      title: articles.title,
      slug: articles.slug,
      metaDescription: articles.metaDescription,
      targetKeyword: articles.targetKeyword,
      category: articles.category,
      content: articles.content,
      status: articles.status,
    })
    .from(articles)
    .where(eq(articles.id, id))
    .limit(1);
  if (!r) return null;
  return {
    id: r.id,
    title: r.title,
    slug: r.slug,
    meta_description: r.metaDescription,
    target_keyword: r.targetKeyword,
    category: r.category,
    content: r.content,
    status: r.status,
  };
}

/**
 * "Old, effectively uncategorized" = null OR still sitting on the default
 * "General" bucket — both are fair game on the bulk-categorize page.
 */
export async function dbAdminUncategorizedArticles(viewer: ArticlesViewer) {
  if (!(await isAdminPg(viewer))) return null;
  const rows = await getDb()
    .select({
      id: articles.id,
      title: articles.title,
      targetKeyword: articles.targetKeyword,
      category: articles.category,
    })
    .from(articles)
    .where(or(isNull(articles.category), eq(articles.category, "General")))
    .orderBy(asc(articles.title));
  return rows.map((r) => ({
    id: r.id,
    title: r.title,
    target_keyword: r.targetKeyword,
    category: r.category,
  }));
}

export interface ArticleInput {
  title: string;
  slug: string;
  meta_description?: string;
  target_keyword?: string;
  category: string;
  content: string;
  status: "draft" | "published" | "archived";
}

function articleValues(d: ArticleInput) {
  return {
    title: d.title,
    slug: d.slug,
    metaDescription: d.meta_description ?? null,
    targetKeyword: d.target_keyword ?? null,
    category: d.category,
    content: d.content,
    status: d.status,
  };
}

/** Create an article. Published rules: published_at is set only when the
 *  article is created published; drafts/archived carry no publish time.
 *  Public blog reads (lib/db/queries/public.ts) filter status='published'. */
export async function createArticlePg(adminId: string, d: ArticleInput): Promise<void> {
  await getDb().transaction(async (tx) => {
    await requireAdminTx(tx, adminId);
    await tx.insert(articles).values({
      ...articleValues(d),
      authorId: adminId,
      publishedAt: d.status === "published" ? new Date() : null,
      updatedAt: new Date(),
    });
  });
}

/**
 * Update an article, row locked. published_at moves only on the
 * transition into published (or if a published row somehow has none);
 * editing an already-published article keeps its original publish time,
 * and unpublishing keeps it too, exactly as the old route did.
 */
export async function patchArticlePg(adminId: string, id: string, d: ArticleInput): Promise<void> {
  await getDb().transaction(async (tx) => {
    await requireAdminTx(tx, adminId);
    const [existing] = await tx
      .select({ status: articles.status, publishedAt: articles.publishedAt })
      .from(articles)
      .where(eq(articles.id, id))
      .for("update");
    if (!existing) throw new ArticlesError("Article not found", 404);
    const shouldSetPublishedAt =
      d.status === "published" && (existing.status !== "published" || existing.publishedAt === null);
    await tx
      .update(articles)
      .set({
        ...articleValues(d),
        publishedAt: shouldSetPublishedAt ? new Date() : existing.publishedAt,
        updatedAt: new Date(),
      })
      .where(eq(articles.id, id));
  });
}

/** Category-only update for the bulk-categorize page. */
export async function patchArticleCategoryPg(adminId: string, id: string, category: string): Promise<void> {
  await getDb().transaction(async (tx) => {
    await requireAdminTx(tx, adminId);
    const rows = await tx
      .update(articles)
      .set({ category, updatedAt: new Date() })
      .where(eq(articles.id, id))
      .returning({ id: articles.id });
    if (!rows.length) throw new ArticlesError("Article not found", 404);
  });
}

/* --------------------------- AI niche detection -------------------------- */

export const AI_DETECTION_PROVIDERS_KEY = "ai_niche_detection_providers";
export const AI_DETECTION_CONFIDENCE_KEY = "ai_niche_detection_min_confidence";
const AI_PROVIDER_IDS = new Set(["claude", "openai", "gemini"]);

/**
 * The two AI-detection settings, and only those two — never a general
 * settings read handed to a page. Writes keep going through
 * /api/settings, whose allowlist already validates both keys.
 */
export async function dbAdminAiDetectionSettings(viewer: ArticlesViewer) {
  if (!(await isAdminPg(viewer))) return null;
  const rows = await getDb()
    .select({ key: siteSettings.key, value: siteSettings.value })
    .from(siteSettings)
    .where(inArray(siteSettings.key, [AI_DETECTION_PROVIDERS_KEY, AI_DETECTION_CONFIDENCE_KEY]));
  let providers: string[] = [];
  let minConfidence = "40";
  for (const row of rows) {
    if (row.key === AI_DETECTION_PROVIDERS_KEY && Array.isArray(row.value)) {
      providers = [...new Set(row.value.filter((v): v is string => typeof v === "string" && AI_PROVIDER_IDS.has(v)))];
    }
    if (row.key === AI_DETECTION_CONFIDENCE_KEY) {
      const n = Number(row.value);
      if (Number.isFinite(n) && n >= 0 && n <= 100) minConfidence = String(row.value);
    }
  }
  return { providers, minConfidence };
}

/* ----------------------------- niche coverage ---------------------------- */

/**
 * Approved-site counts per niche plus the last 30 weak/failed buyer
 * scans. Counts are a real GROUP BY count: the old page fetched one row
 * per site and counted in JS, which the legacy API truncated at 1,000
 * rows, silently undercounting every niche past that. Scan rows are an
 * explicit allowlist (no buyer id, budget or matched-site ids).
 */
export async function dbAdminNicheCoverage(viewer: ArticlesViewer) {
  if (!(await isAdminPg(viewer))) return null;
  const db = getDb();
  const [counts, scans] = await Promise.all([
    db
      .select({ niche: sites.niche, n: count() })
      .from(sites)
      .where(eq(sites.status, "approved"))
      .groupBy(sites.niche),
    db
      .select({
        id: buyerSiteScans.id,
        url: buyerSiteScans.url,
        detectedNiche: buyerSiteScans.detectedNiche,
        confidence: buyerSiteScans.confidence,
        status: buyerSiteScans.status,
        errorMessage: buyerSiteScans.errorMessage,
        createdAt: buyerSiteScans.createdAt,
      })
      .from(buyerSiteScans)
      .where(or(eq(buyerSiteScans.status, "failed"), lt(buyerSiteScans.confidence, "40")))
      .orderBy(desc(buyerSiteScans.createdAt))
      .limit(30),
  ]);
  const countByNiche: Record<string, number> = {};
  for (const r of counts) countByNiche[r.niche] = Number(r.n);
  return {
    countByNiche,
    weakScans: scans.map((s) => ({
      id: s.id,
      url: s.url,
      detected_niche: s.detectedNiche,
      // Drizzle returns numeric columns as strings; the page expects a number.
      confidence: s.confidence === null ? null : Number(s.confidence),
      status: s.status,
      error_message: s.errorMessage,
      created_at: s.createdAt.toISOString(),
    })),
  };
}

/* ------------------------- public price check ---------------------------- */

/**
 * Prices only — one integer column — for APPROVED listings in a DR
 * window (optionally one niche, translated through
 * NICHE_LISTING_CATEGORIES; an unmapped niche honestly matches
 * nothing). The window uses the Ahrefs-verified DR when there is one,
 * falling back to the seller-reported value. No domain, url, owner or any other
 * listing field is ever selected, so nothing here can leak a real
 * domain or seller; the route only returns summary statistics. No row
 * limit: the old masked-view read capped at 1,000 rows, which biased
 * the statistics once a DR window held more listings than that.
 */
export async function dbToolPriceAmounts(lo: number, hi: number, niche: string | null): Promise<number[]> {
  const effectiveDr = sql`coalesce(${sites.drVerified}, ${sites.dr})`;
  const conditions = [
    eq(sites.status, "approved"),
    gte(effectiveDr, lo),
    lte(effectiveDr, hi),
    isNotNull(sites.priceAmount),
  ];
  if (niche) {
    const listingCategories = listingCategoriesForNiche(niche);
    if (!listingCategories.length) return [];
    conditions.push(inArray(sites.niche, listingCategories));
  }
  const rows = await getDb()
    .select({ priceAmount: sites.priceAmount })
    .from(sites)
    .where(and(...conditions));
  return rows.map((r) => Number(r.priceAmount)).filter((n) => Number.isFinite(n));
}
