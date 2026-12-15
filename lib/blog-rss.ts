/**
 * RSS 2.0 for the blog (pure, unit-tested in tests/blog-rss.test.ts).
 *
 * Deliberately thin: title, link, the article's own meta description,
 * category and -- only when the row has one -- its publication date.
 * That date is already public (the sitemap serves it as lastmod and the
 * article schema as datePublished), so the feed reveals nothing new;
 * the blog pages themselves still show no author and no date, and no
 * author is invented here either. Full article bodies stay out: the
 * feed points at the article instead of republishing it.
 */
export interface RssArticle {
  slug: string;
  title: string;
  meta_description?: string | null;
  category?: string | null;
  published_at?: string | null;
}

/** XML text: escape the five markup characters and drop characters XML 1.0 forbids. */
export function escapeXml(value: string): string {
  return value
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function buildBlogRss(articles: RssArticle[], base: string): string {
  const root = base.replace(/\/+$/, "");
  const items = articles
    .filter((a) => a.slug?.trim() && a.title?.trim())
    .map((a) => {
      const url = `${root}/blog/${encodeURIComponent(a.slug.trim())}`;
      const published = a.published_at ? new Date(a.published_at) : null;
      const lines = [
        "    <item>",
        `      <title>${escapeXml(a.title.trim())}</title>`,
        `      <link>${escapeXml(url)}</link>`,
        `      <guid isPermaLink="true">${escapeXml(url)}</guid>`,
      ];
      if (a.meta_description?.trim()) {
        lines.push(`      <description>${escapeXml(a.meta_description.trim())}</description>`);
      }
      if (a.category?.trim()) {
        lines.push(`      <category>${escapeXml(a.category.trim())}</category>`);
      }
      // An unparseable/missing date is omitted, never replaced with "now".
      if (published && !Number.isNaN(published.getTime())) {
        lines.push(`      <pubDate>${published.toUTCString()}</pubDate>`);
      }
      lines.push("    </item>");
      return lines.join("\n");
    });

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">',
    "  <channel>",
    "    <title>LinkLazy Blog</title>",
    `    <link>${escapeXml(`${root}/blog`)}</link>`,
    "    <description>Guides on link building, guest posting, and growing organic traffic through backlink exchange.</description>",
    "    <language>en</language>",
    `    <atom:link href="${escapeXml(`${root}/blog/rss.xml`)}" rel="self" type="application/rss+xml" />`,
    ...items,
    "  </channel>",
    "</rss>",
    "",
  ].join("\n");
}
