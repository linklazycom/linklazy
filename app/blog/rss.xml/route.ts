import { buildBlogRss } from "@/lib/blog-rss";
import { siteUrl } from "@/lib/seo";
import { dbBlogArticlesList } from "@/lib/db/queries/public";

// Per request, like the sitemap: a build has no DATABASE_URL, and baking
// in an empty feed would be worse than none. Published articles only
// (dbBlogArticlesList enforces that), newest first, capped at 50. A real
// database error is left to throw, so readers keep the last good feed
// rather than being handed an empty one.
export const dynamic = "force-dynamic";

export async function GET() {
  const articles = process.env.DATABASE_URL ? await dbBlogArticlesList(50) : [];
  return new Response(buildBlogRss(articles, siteUrl()), {
    headers: {
      "Content-Type": "application/rss+xml; charset=utf-8",
      // Public, identical for everyone: a short shared cache is safe here
      // (unlike the personalised HTML pages).
      "Cache-Control": "public, max-age=1800, stale-while-revalidate=86400",
    },
  });
}
