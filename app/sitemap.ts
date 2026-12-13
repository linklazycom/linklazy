import type { MetadataRoute } from "next";
import { createClient } from "@/lib/supabase/server";
import { STATIC_SITEMAP } from "@/lib/seo";
import { fetchAllApprovedSiteIds, getApprovedListingCounts } from "@/lib/listing-counts";
import { isDbReadsEnabled } from "@/lib/db/flag";

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const siteUrl = process.env.NEXT_PUBLIC_SITE_URL ?? "https://linklazy.com";
  const supabase = await createClient();

  // One shared list (lib/seo), so a new public page cannot be forgotten here.
  const staticPages: MetadataRoute.Sitemap = STATIC_SITEMAP.map((p) => ({ url: `${siteUrl}${p.path}`, changeFrequency: p.changeFrequency, priority: p.priority }));

  const articles = isDbReadsEnabled()
    ? await import("@/lib/db/queries/public").then((m) => m.dbSitemapArticles()).catch(() => null)
    : (await supabase
        .from("articles")
        .select("slug, category, tags, published_at")
        .eq("status", "published")).data;

  const articlePages: MetadataRoute.Sitemap = (articles ?? []).map((a) => ({
    url: `${siteUrl}/blog/${a.slug}`,
    lastModified: a.published_at ? new Date(a.published_at) : undefined,
    changeFrequency: "monthly",
    priority: 0.6,
  }));

  const uniqueCategories = [
    ...new Set((articles ?? []).map((a) => a.category).filter((c): c is string => Boolean(c))),
  ];
  const categoryPages: MetadataRoute.Sitemap = uniqueCategories.map((cat) => ({
    url: `${siteUrl}/blog/category/${encodeURIComponent(cat.toLowerCase().replace(/\s+/g, "-"))}`,
    changeFrequency: "weekly",
    priority: 0.5,
  }));

  // Tag pages are noindex (mostly single-use thin pages) and stay out
  // of the sitemap; category pages carry the silo structure instead.
  const tagPages: MetadataRoute.Sitemap = [];

  const { data: caseStudies } = await supabase
    .from("case_studies")
    .select("slug, created_at")
    .eq("published", true);

  const caseStudyPages: MetadataRoute.Sitemap = (caseStudies ?? []).map((c) => ({
    url: `${siteUrl}/case-studies/${c.slug}`,
    lastModified: c.created_at ? new Date(c.created_at) : undefined,
    changeFrequency: "monthly",
    priority: 0.5,
  }));

  const sites = await fetchAllApprovedSiteIds(supabase);

  const sitePages: MetadataRoute.Sitemap = sites.map((s) => ({
    url: `${siteUrl}/browse/${s.id}`,
    lastModified: s.updated_at ? new Date(s.updated_at) : undefined,
    changeFrequency: "weekly",
    priority: 0.5,
  }));

  const { nicheCounts } = await getApprovedListingCounts(supabase);
  const uniqueNiches = [...nicheCounts.keys()].map((n) => n.toLowerCase().trim());
  const nichePages: MetadataRoute.Sitemap = uniqueNiches.map((niche) => ({
    url: `${siteUrl}/niches/${encodeURIComponent(niche)}`,
    changeFrequency: "weekly",
    priority: 0.6,
  }));

  return [
    ...staticPages,
    ...articlePages,
    ...categoryPages,
    ...tagPages,
    ...caseStudyPages,
    ...sitePages,
    ...nichePages,
  ];
}
