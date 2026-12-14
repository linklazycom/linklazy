import { ImageResponse } from "next/og";
import { and, eq } from "drizzle-orm";
import { getDb } from "@/lib/db/client";
import { articles } from "@/lib/db/schema";
import { OgCard, OG_SIZE } from "@/components/seo/og-card";
import { clampText } from "@/lib/seo";

export const runtime = "nodejs"; // pg
export const alt = "LinkLazy blog article";
export const size = OG_SIZE;
export const contentType = "image/png";

/** A share picture with the article's own title. Falls back to a generic
 *  title if the article cannot be read. Batch F: AdminBolt PG, published
 *  rows only (a draft slug gets the generic card, never its title). */
export default async function Image({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  let title = "LinkLazy blog";
  try {
    if (slug && slug.length <= 200) {
      const [row] = await getDb().select({ title: articles.title }).from(articles)
        .where(and(eq(articles.slug, slug), eq(articles.status, "published"))).limit(1);
      if (row?.title) title = clampText(String(row.title), 110);
    }
  } catch {
    // keep the generic title
  }
  return new ImageResponse(<OgCard eyebrow="Blog" title={title} />, { ...OG_SIZE });
}
