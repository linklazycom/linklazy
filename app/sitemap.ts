import type { MetadataRoute } from "next";
import { unstable_cache } from "next/cache";
import { STATIC_SITEMAP, siteUrl } from "@/lib/seo";
import { fetchAllApprovedSiteIds, getApprovedListingCounts } from "@/lib/listing-counts";
import { dbCaseStudies, dbSitemapArticles } from "@/lib/db/queries/public";

// Batch G: PostgreSQL only. Rendered per request, never at build time —
// the legacy client read cookies, which made this dynamic by accident;
// without it Next would prerender the sitemap during a build that has no
// DATABASE_URL (CI, the deploy workflow) and bake in a static-only
// sitemap for good. With no DATABASE_URL at runtime the shared static
// list is still served instead of a 500; a real database error is left
// to throw, so search engines keep the last good sitemap rather than
// being handed an empty one.
export const dynamic = "force-dynamic";

/** Database part cached 30 minutes (Batch N): the route stays
 * force-dynamic so a DB-less build can never bake in a static-only
 * sitemap, but crawlers no longer re-run the database queries for a
 * 325KB file on every hit. A new listing/article appears within 30
 * minutes; a database error still throws (throws are not cached), so
 * engines keep the last good sitemap. Dates are ISO strings because the
 * data cache serialises its value. */
const cachedDbPages = unstable_cache(
  async (base: string): Promise<MetadataRoute.Sitemap> => dbPages(base),
  ["linklazy-sitemap-db"],
  { revalidate: 1800 }
);

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  // Shared helper: one fallback host and no trailing slash, so the
  // sitemap can never disagree with canonicals/metadata.
  const base = siteUrl();

  // One shared list (lib/seo), so a new public page cannot be forgotten here.
  const staticPages: MetadataRoute.Sitemap = STATIC_SITEMAP.map((p) => ({ url: `${base}${p.path}`, changeFrequency: p.changeFrequency, priority: p.priority }));

  if (!process.env.DATABASE_URL) return staticPages;
  return [...staticPages, ...(await cachedDbPages(base))];
}

async function dbPages(base: string): Promise<MetadataRoute.Sitemap> {

  // Published articles only (lib/db/queries/public.ts).
  const articles = await dbSitemapArticles();

  const articlePages: MetadataRoute.Sitemap = (articles ?? []).map((a) => ({
    url: `${base}/blog/${a.slug}`,
    lastModified: a.published_at ? new Date(a.published_at).toISOString() : undefined,
    changeFrequency: "monthly",
    priority: 0.6,
  }));

  // Dedupe AFTER slugifying, so "Link Building" and "link building"
  // cannot produce the same URL twice.
  const uniqueCategories = [
    ...new Set(
      (articles ?? [])
        .map((a) => a.category?.trim().toLowerCase().replace(/\s+/g, "-"))
        .filter((c): c is string => Boolean(c)),
    ),
  ];
  const categoryPages: MetadataRoute.Sitemap = uniqueCategories.map((cat) => ({
    url: `${base}/blog/category/${encodeURIComponent(cat)}`,
    changeFrequency: "weekly",
    priority: 0.5,
  }));

  // Tag pages are noindex (mostly single-use thin pages) and stay out
  // of the sitemap; category pages carry the silo structure instead.
  const tagPages: MetadataRoute.Sitemap = [];

  // Published case studies only.
  const caseStudies = await dbCaseStudies();

  const caseStudyPages: MetadataRoute.Sitemap = (caseStudies ?? []).map((c) => ({
    url: `${base}/case-studies/${c.slug}`,
    lastModified: c.created_at ? new Date(c.created_at).toISOString() : undefined,
    changeFrequency: "monthly",
    priority: 0.5,
  }));

  const sites = await fetchAllApprovedSiteIds();

  const sitePages: MetadataRoute.Sitemap = sites.map((s) => ({
    url: `${base}/browse/${s.id}`,
    lastModified: s.updated_at ? new Date(s.updated_at).toISOString() : undefined,
    changeFrequency: "weekly",
    priority: 0.5,
  }));

  const { nicheCounts } = await getApprovedListingCounts();
  // Same rule: normalise first, then dedupe, and never emit an empty niche.
  const uniqueNiches = [...new Set([...nicheCounts.keys()].map((n) => n.toLowerCase().trim()).filter(Boolean))];
  const nichePages: MetadataRoute.Sitemap = uniqueNiches.map((niche) => ({
    url: `${base}/niches/${encodeURIComponent(niche)}`,
    changeFrequency: "weekly",
    priority: 0.6,
  }));

  return [
    ...articlePages,
    ...categoryPages,
    ...tagPages,
    ...caseStudyPages,
    ...sitePages,
    ...nichePages,
  ];
}
