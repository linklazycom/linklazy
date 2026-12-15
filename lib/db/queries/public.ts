import { and, arrayContains, count, desc, eq, ilike, inArray, ne, or, sql, type SQL } from "drizzle-orm";
import { getDb } from "../client";
import { articles, caseStudies, disputes, orders, sites, siteSettings } from "../schema";
import { listingCategoriesForNiche } from "@/lib/niches";

/**
 * Public read paths on AdminBolt PostgreSQL (Batch B: PostgreSQL only,
 * no legacy fallback in the files that own these reads).
 * Return shapes mirror the rows the pages already consume
 * (snake_case fields, ISO date strings) so wiring is drop-in.
 *
 * Visibility is enforced here, not by row-level security: listings are
 * always `approved`, articles `published`, case studies `published`,
 * and a listing domain is masked before it leaves this module. Seller
 * names and avatars are never selected.
 */
/** TS port of public.mask_domain() from the schema dump. */
export function maskDomain(domain: string | null): string | null {
  if (!domain) return null;
  if (!domain.includes(".")) return "****";
  const base = domain.replace(/\.[^.]*$/, "");
  const tld = domain.match(/[^.]*$/)?.[0] ?? "";
  const head = base.slice(0, 2);
  return head + "*".repeat(Math.max(4, base.length - head.length)) + "." + tld;
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&");
}

function boundedLimit(limit: number, max = 100): number {
  return Number.isFinite(limit) ? Math.min(max, Math.max(1, Math.floor(limit))) : 1;
}

function boundedOffset(offset: number): number {
  return Number.isFinite(offset) ? Math.min(1_000_000, Math.max(0, Math.floor(offset))) : 0;
}

export async function dbApprovedListingCounts() {
  const rows = await getDb()
    .select({ niche: sites.niche, n: count() })
    .from(sites)
    .where(eq(sites.status, "approved"))
    .groupBy(sites.niche);
  const nicheCounts = new Map<string, number>();
  let total = 0;
  for (const r of rows) {
    const niche = r.niche?.trim();
    // Accumulate: rows that differ only in surrounding whitespace group
    // separately in SQL but are one niche on the pages.
    if (niche) nicheCounts.set(niche, (nicheCounts.get(niche) ?? 0) + Number(r.n));
    total += Number(r.n);
  }
  return { total, nicheCounts };
}

export async function dbApprovedSiteIds() {
  const rows = await getDb()
    .select({ id: sites.id, updatedAt: sites.updatedAt })
    .from(sites)
    .where(eq(sites.status, "approved"))
    .orderBy(sites.id);
  return rows.map((r) => ({ id: r.id, updated_at: r.updatedAt?.toISOString() ?? null }));
}

export async function dbNicheList() {
  const { nicheCounts } = await dbApprovedListingCounts();
  return [...nicheCounts.entries()]
    .map(([niche, count]) => ({ niche, count }))
    .sort((a, b) => b.count - a.count);
}

/** Newest approved listings for the homepage / blog sidebar (masked). */
export async function dbFreshApprovedSites(limit = 6) {
  const rows = await getDb()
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
    .where(eq(sites.status, "approved"))
    .orderBy(desc(sites.createdAt))
    .limit(boundedLimit(limit));
  return rows.map((r) => ({
    ...r,
    domain: maskDomain(r.domain) ?? "****",
    created_at: r.created_at?.toISOString() ?? null,
  }));
}

/**
 * SQL twin of maskDomain() above, so search can match only what a
 * visitor already sees. The real domain is never a search predicate:
 * matching it would let anonymous visitors probe whether a masked
 * listing is a specific site.
 */
function maskedDomainSql() {
  const d = sites.domain;
  const base = sql`regexp_replace(${d}, '\\.[^.]*$', '')`;
  return sql<string | null>`case
    when ${d} is null then null
    when position('.' in ${d}) = 0 then '****'
    else substr(${base}, 1, 2)
      || repeat('*', greatest(4, length(${base}) - length(substr(${base}, 1, 2))))
      || '.' || regexp_replace(${d}, '^.*\\.', '')
  end`;
}

/** Autocomplete: every word must match the masked domain or the niche. */
export async function dbSearchApprovedSites(words: string[], limit = 8) {
  const terms = words.map((w) => w.trim()).filter(Boolean).slice(0, 5);
  if (!terms.length) return [];
  const conditions: SQL[] = [eq(sites.status, "approved")];
  for (const term of terms) {
    const pattern = `%${escapeLike(term)}%`;
    const either = or(ilike(maskedDomainSql(), pattern), ilike(sites.niche, pattern));
    if (either) conditions.push(either);
  }
  const rows = await getDb()
    .select({
      id: sites.id,
      domain: sites.domain,
      niche: sites.niche,
      da: sites.da,
      dr: sites.dr,
      dr_verified: sites.drVerified,
      price_amount: sites.priceAmount,
      link_type: sites.linkType,
    })
    .from(sites)
    .where(and(...conditions))
    .orderBy(sql`${sites.da} desc nulls last`, sites.id)
    .limit(boundedLimit(limit, 20));
  return rows.map((r) => ({ ...r, domain: maskDomain(r.domain) ?? "****" }));
}

/**
 * Public (non-personalized) candidates + exact total for a detected or
 * picked niche. The niche is translated through
 * NICHE_LISTING_CATEGORIES first: listing category labels differ from
 * detector niche names, so an exact-string match returned nothing for
 * most niches. An unmapped niche is an honest empty result, never a
 * substitute category. DR ordering (and the DR returned) prefers the
 * Ahrefs-verified value over the seller-reported one.
 */
export async function dbRecommendationSites(niche: string, limit = 30) {
  const listingCategories = listingCategoriesForNiche(niche);
  if (!listingCategories.length) return { sites: [], totalInNiche: 0, listingCategories };
  const where = and(eq(sites.status, "approved"), inArray(sites.niche, listingCategories));
  const db = getDb();
  const [rows, totals] = await Promise.all([
    db
      .select({
        id: sites.id,
        niche: sites.niche,
        dr: sql<number | null>`coalesce(${sites.drVerified}, ${sites.dr})`,
        dr_verified: sites.drVerified,
        da: sites.da,
        price_amount: sites.priceAmount,
        turnaround_hours: sites.turnaroundHours,
      })
      .from(sites)
      .where(where)
      .orderBy(sql`coalesce(${sites.drVerified}, ${sites.dr}) desc nulls last`, sites.id)
      .limit(boundedLimit(limit)),
    db.select({ n: count() }).from(sites).where(where),
  ]);
  return { sites: rows, totalInNiche: Number(totals[0]?.n ?? 0), listingCategories };
}

export async function dbCaseStudies() {
  const rows = await getDb()
    .select({
      slug: caseStudies.slug,
      title: caseStudies.title,
      summary: caseStudies.summary,
      metric_before: caseStudies.metricBefore,
      metric_after: caseStudies.metricAfter,
      created_at: caseStudies.createdAt,
    })
    .from(caseStudies)
    .where(eq(caseStudies.published, true))
    .orderBy(desc(caseStudies.createdAt));
  return rows.map((r) => ({ ...r, created_at: r.created_at.toISOString() }));
}

export async function dbCaseStudyBySlug(slug: string) {
  if (!slug || slug.length > 200) return null;
  const [row] = await getDb()
    .select({
      title: caseStudies.title,
      summary: caseStudies.summary,
      content: caseStudies.content,
      metric_before: caseStudies.metricBefore,
      metric_after: caseStudies.metricAfter,
      created_at: caseStudies.createdAt,
    })
    .from(caseStudies)
    .where(and(eq(caseStudies.slug, slug), eq(caseStudies.published, true)))
    .limit(1);
  return row ? { ...row, created_at: row.created_at.toISOString() } : null;
}

/**
 * Platform-wide trust aggregates only — counts, never order/dispute rows.
 * Same definitions the trust page used before: finished paid orders,
 * the disputed subset, and disputes no longer `open`.
 */
export async function dbTrustCounts() {
  const db = getDb();
  const finished = and(
    eq(orders.orderType, "paid"),
    inArray(orders.status, ["accepted", "disputed", "refunded"]),
  );
  const [total, disputed, resolved] = await Promise.all([
    db.select({ n: count() }).from(orders).where(finished),
    db
      .select({ n: count() })
      .from(orders)
      .where(and(eq(orders.orderType, "paid"), eq(orders.status, "disputed"))),
    db.select({ n: count() }).from(disputes).where(ne(disputes.status, "open")),
  ]);
  return {
    liveTotal: Number(total[0]?.n ?? 0),
    liveDisputed: Number(disputed[0]?.n ?? 0),
    liveResolvedCount: Number(resolved[0]?.n ?? 0),
  };
}

const articleListCols = {
  slug: articles.slug,
  title: articles.title,
  meta_description: articles.metaDescription,
  target_keyword: articles.targetKeyword,
  category: articles.category,
  tags: articles.tags,
  published_at: articles.publishedAt,
};

type ArticleListRow = {
  slug: string;
  title: string;
  meta_description: string | null;
  target_keyword: string | null;
  category: string | null;
  tags: string[] | null;
  published_at: Date | null;
};

function isoRows(rows: ArticleListRow[]) {
  return rows.map((r) => ({
    ...r,
    published_at: r.published_at?.toISOString() ?? null,
  }));
}

async function articlePage(where: SQL | undefined, limit: number, offset: number) {
  const db = getDb();
  const [rows, totals] = await Promise.all([
    db
      .select(articleListCols)
      .from(articles)
      .where(where)
      .orderBy(desc(articles.publishedAt))
      .limit(boundedLimit(limit))
      .offset(boundedOffset(offset)),
    db.select({ n: count() }).from(articles).where(where),
  ]);
  return { articles: isoRows(rows), count: Number(totals[0]?.n ?? 0) };
}

export async function dbBlogArticlesList(limit = 100, offset = 0) {
  const rows = await getDb()
    .select(articleListCols)
    .from(articles)
    .where(eq(articles.status, "published"))
    .orderBy(desc(articles.publishedAt))
    .limit(boundedLimit(limit))
    .offset(boundedOffset(offset));
  return isoRows(rows);
}

/** Blog index page + exact total (the list helper above has no count). */
export async function dbBlogArticlesPage(limit = 10, offset = 0) {
  return articlePage(eq(articles.status, "published"), limit, offset);
}

export async function dbPublishedArticleCategories(): Promise<string[]> {
  const rows = await getDb()
    .selectDistinct({ category: articles.category })
    .from(articles)
    .where(eq(articles.status, "published"));
  return Array.from(new Set(rows.map((r) => r.category || "General"))).sort();
}

export async function dbBlogArticlesByCategory(category: string, limit = 100, offset = 0) {
  const rows = await getDb()
    .select(articleListCols)
    .from(articles)
    .where(and(eq(articles.status, "published"), eq(articles.category, category)))
    .orderBy(desc(articles.publishedAt))
    .limit(boundedLimit(limit))
    .offset(boundedOffset(offset));
  return isoRows(rows);
}

/**
 * Category landing page: case-insensitive exact label (LIKE wildcards in
 * the label are escaped, so "%" cannot list everything) + exact total.
 */
export async function dbBlogCategoryPage(label: string, limit = 10, offset = 0) {
  if (!label || label.length > 200) return { articles: [], count: 0 };
  return articlePage(
    and(eq(articles.status, "published"), ilike(articles.category, escapeLike(label))),
    limit,
    offset,
  );
}

export async function dbBlogTagPage(tag: string, limit = 10, offset = 0) {
  if (!tag || tag.length > 200) return { articles: [], count: 0 };
  return articlePage(
    and(eq(articles.status, "published"), arrayContains(articles.tags, [tag])),
    limit,
    offset,
  );
}

export async function dbBlogArticleBySlug(slug: string) {
  if (!slug || slug.length > 200) return null;
  const [row] = await getDb()
    .select({
      title: articles.title,
      content: articles.content,
      target_keyword: articles.targetKeyword,
      meta_description: articles.metaDescription,
      category: articles.category,
      tags: articles.tags,
      published_at: articles.publishedAt,
      updated_at: articles.updatedAt,
    })
    .from(articles)
    .where(and(eq(articles.slug, slug), eq(articles.status, "published")))
    .limit(1);
  if (!row) return null;
  return {
    ...row,
    published_at: row.published_at?.toISOString() ?? null,
    updated_at: row.updated_at?.toISOString() ?? null,
  };
}

export async function dbRelatedArticles(category: string, excludeSlug: string, limit = 4) {
  return getDb()
    .select({ slug: articles.slug, title: articles.title })
    .from(articles)
    .where(
      and(
        eq(articles.status, "published"),
        eq(articles.category, category),
        ne(articles.slug, excludeSlug),
      ),
    )
    .orderBy(desc(articles.publishedAt))
    .limit(boundedLimit(limit, 20));
}

export async function dbSitemapArticles() {
  const rows = await getDb()
    .select({
      slug: articles.slug,
      category: articles.category,
      tags: articles.tags,
      published_at: articles.publishedAt,
    })
    .from(articles)
    .where(eq(articles.status, "published"));
  return rows.map((r) => ({ ...r, published_at: r.published_at?.toISOString() ?? null }));
}

export async function dbSiteSettings(): Promise<Record<string, unknown>> {
  const rows = await getDb()
    .select({ key: siteSettings.key, value: siteSettings.value })
    .from(siteSettings);
  const out: Record<string, unknown> = {};
  for (const r of rows) out[r.key] = r.value;
  return out;
}

/**
 * BDT-per-USD rate for /api/currency, read from PostgreSQL site_settings
 * here because lib/exchange-rate.ts belongs to a later batch. A missing
 * or invalid setting keeps the route's long-standing 125 default; a
 * database error is left to the caller to report without detail.
 */
export async function dbBdtPerUsd(): Promise<number> {
  const [row] = await getDb()
    .select({ value: siteSettings.value })
    .from(siteSettings)
    .where(eq(siteSettings.key, "bdt_per_usd"))
    .limit(1);
  const rate = Number(row?.value ?? 125);
  return Number.isFinite(rate) && rate > 0 ? rate : 125;
}
