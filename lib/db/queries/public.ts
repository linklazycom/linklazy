import { and, count, desc, eq, ne } from "drizzle-orm";
import { getDb } from "../client";
import { articles, sites, siteSettings } from "../schema";

/**
 * Public read paths on AdminBolt PostgreSQL (migration Batch 3).
 * Gated by DB_READS=on; callers fall back to Supabase when off.
 * Return shapes mirror the Supabase rows the pages already consume
 * (snake_case fields, ISO date strings) so wiring is drop-in.
 */
export function isDbReadsEnabled(): boolean {
  return process.env.DB_READS === "on" && Boolean(process.env.DATABASE_URL);
}

/** TS port of public.mask_domain() from the schema dump. */
export function maskDomain(domain: string | null): string | null {
  if (!domain) return null;
  if (!domain.includes(".")) return "****";
  const base = domain.replace(/\.[^.]*$/, "");
  const tld = domain.match(/[^.]*$/)?.[0] ?? "";
  const head = base.slice(0, 2);
  return head + "*".repeat(Math.max(4, base.length - head.length)) + "." + tld;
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
    if (niche) nicheCounts.set(niche, Number(r.n));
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
    .map(([niche, n]) => ({ niche, count: n }))
    .sort((a, b) => b.count - a.count);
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

function isoRows<T extends Record<string, unknown>>(rows: T[]) {
  return rows.map((r) => ({
    ...r,
    published_at: r.published_at instanceof Date ? r.published_at.toISOString() : (r.published_at ?? null),
  }));
}

export async function dbBlogArticlesList(limit = 100, offset = 0) {
  const rows = await getDb()
    .select(articleListCols)
    .from(articles)
    .where(eq(articles.status, "published"))
    .orderBy(desc(articles.publishedAt))
    .limit(limit)
    .offset(offset);
  return isoRows(rows);
}

export async function dbBlogArticlesByCategory(category: string, limit = 100, offset = 0) {
  const rows = await getDb()
    .select(articleListCols)
    .from(articles)
    .where(and(eq(articles.status, "published"), eq(articles.category, category)))
    .orderBy(desc(articles.publishedAt))
    .limit(limit)
    .offset(offset);
  return isoRows(rows);
}

export async function dbBlogArticleBySlug(slug: string) {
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
    .limit(limit);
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
  return isoRows(rows);
}

export async function dbSiteSettings(): Promise<Record<string, unknown>> {
  const rows = await getDb()
    .select({ key: siteSettings.key, value: siteSettings.value })
    .from(siteSettings);
  const out: Record<string, unknown> = {};
  for (const r of rows) out[r.key] = r.value;
  return out;
}
