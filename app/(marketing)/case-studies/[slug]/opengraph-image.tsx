import { ImageResponse } from "next/og";
import { and, eq } from "drizzle-orm";
import { getDb } from "@/lib/db/client";
import { caseStudies } from "@/lib/db/schema";
import { OgCard, OG_SIZE } from "@/components/seo/og-card";
import { clampText } from "@/lib/seo";

export const runtime = "nodejs"; // pg
export const alt = "LinkLazy case study";
export const size = OG_SIZE;
export const contentType = "image/png";

/** Batch F: AdminBolt PG, published rows only, title column only. */
export default async function Image({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  let title = "LinkLazy case study";
  try {
    if (slug && slug.length <= 200) {
      const [row] = await getDb().select({ title: caseStudies.title }).from(caseStudies)
        .where(and(eq(caseStudies.slug, slug), eq(caseStudies.published, true))).limit(1);
      if (row?.title) title = clampText(String(row.title), 110);
    }
  } catch {
    // keep the generic title
  }
  return new ImageResponse(<OgCard eyebrow="Case study" title={title} />, { ...OG_SIZE });
}
