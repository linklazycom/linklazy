import { JsonLd } from "@/components/seo/json-ld";
import { breadcrumbSchema } from "@/lib/seo";
import { notFound } from "next/navigation";
import type { Metadata } from "next";
import { marked } from "marked";
import { dbCaseStudyBySlug } from "@/lib/db/queries/public";
import { sanitizeArticleHtml } from "@/lib/sanitize-html";

export async function generateMetadata({
  params,
}: {
  params: Promise<{ slug: string }>;
}): Promise<Metadata> {
  const { slug } = await params;
  const study = await dbCaseStudyBySlug(slug);

  if (!study) return {};
  return {
    title: study.title,
    description: study.summary,
    alternates: { canonical: `/case-studies/${slug}` },
    openGraph: { type: "article", title: study.title, description: study.summary, url: `/case-studies/${slug}` },
  };
}

export default async function CaseStudyPage({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;
  // Published rows only; an unpublished slug is a 404 (Batch B).
  const study = await dbCaseStudyBySlug(slug);

  if (!study) notFound();

  // Same defensive guard as app/blog/[slug]/page.tsx — a row with an
  // empty/missing body shouldn't crash the whole route.
  const hasContent = typeof study.content === "string" && study.content.trim().length > 0;
  const html = hasContent ? sanitizeArticleHtml((await marked.parse(study.content)) as string) : "";
  const siteUrl = process.env.NEXT_PUBLIC_SITE_URL ?? "https://linklazy.com";

  const schema = {
    "@context": "https://schema.org",
    "@type": "Article",
    headline: study.title,
    description: study.summary,
    datePublished: study.created_at,
    author: { "@type": "Organization", name: "LinkLazy" },
    mainEntityOfPage: { "@type": "WebPage", "@id": `${siteUrl}/case-studies/${slug}` },
  };

  return (
    <main className="mx-auto max-w-2xl px-6 py-16">
      <JsonLd data={schema} />
      <JsonLd data={breadcrumbSchema([{ name: "Home", path: "/" }, { name: "Case studies", path: "/case-studies" }, { name: study.title, path: `/case-studies/${slug}` }])} />
      <p className="mb-2 font-mono text-xs uppercase tracking-widest text-brand-violet">Case study</p>
      <h1 className="mb-4 font-display text-3xl font-medium">{study.title}</h1>
      {study.metric_before && study.metric_after && (
        <div className="mb-8 inline-block rounded-chip bg-brand-soft px-4 py-2 text-sm font-medium text-brand-violet">
          {study.metric_before} → {study.metric_after}
        </div>
      )}
      {hasContent ? (
        <div className="article-content" dangerouslySetInnerHTML={{ __html: html }} />
      ) : (
        <p className="text-muted">This case study&apos;s content isn&apos;t published yet.</p>
      )}
    </main>
  );
}
