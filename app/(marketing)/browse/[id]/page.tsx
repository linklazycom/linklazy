import { cache } from "react";
import { JsonLd } from "@/components/seo/json-ld";
import { breadcrumbSchema } from "@/lib/seo";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { SiteDetailClient } from "./site-detail-client";
import { getSiteSettingsCached } from "@/lib/site-settings";
import { siteUrl as sharedSiteUrl } from "@/lib/seo";

// Batch A part 2: public fields come from AdminBolt PostgreSQL
// (lib/db/queries/site-detail.ts), not the Supabase sites_public view.
// Approved listings only, and domain/url are not selected at all —
// they're intentionally hidden until a buyer unlocks the listing, and
// metadata is public (visible in page source, search results, link
// previews) even to someone who never opens the page. cache() dedupes
// the generateMetadata + page calls within one request; the PG module
// is lazy-imported, matching the other migrated reads. A database
// error propagates as a 500 rather than a 404 that would tell search
// engines the listing is gone.
const getPublicSiteFields = cache(async (id: string) => {
  const { dbPublicSiteFields } = await import("@/lib/db/queries/site-detail");
  return dbPublicSiteFields(id);
});

export async function generateMetadata({
  params,
}: {
  params: Promise<{ id: string }>;
}): Promise<Metadata> {
  const { id } = await params;
  const site = await getPublicSiteFields(id);

  if (!site) {
    return { title: "Listing not found" };
  }

  const dr = site.dr_verified ?? site.dr ?? null;
  const orderType =
    site.accepts_paid && site.accepts_exchange
      ? "paid placement or exchange"
      : site.accepts_paid
        ? "paid placement"
        : "link exchange";

  // No "| LinkLazy" here: the root layout title template adds it.
  const title = `${site.niche} ${site.link_type} backlink site${dr != null ? ` — DR ${dr}` : ""}`;
  const description = [
    `${site.niche} site available for ${orderType} on LinkLazy.`,
    dr != null ? `Domain Rating ${dr}.` : null,
    site.da != null ? `DA ${site.da}.` : null,
    site.organic_traffic != null ? `~${site.organic_traffic.toLocaleString()} monthly organic visits.` : null,
    site.price_amount != null ? `Starting from ৳${site.price_amount.toLocaleString()}.` : null,
  ]
    .filter(Boolean)
    .join(" ");

  const siteUrl = sharedSiteUrl();
  const canonical = `${siteUrl}/browse/${site.id}`;

  return {
    title,
    description,
    alternates: { canonical },
    openGraph: {
      title: `${title} | LinkLazy`,
      description,
      url: canonical,
      type: "website",
    },
    twitter: {
      card: "summary",
      title: `${title} | LinkLazy`,
      description,
    },
  };
}

export default async function PublicSiteDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const site = await getPublicSiteFields(id);
  if (!site) notFound();

  const siteUrl = sharedSiteUrl();
  const dr = site.dr_verified ?? site.dr ?? null;

  // Product/Offer structured data for rich search results. Deliberately
  // omits the actual domain/URL (still hidden pre-unlock) and uses the
  // marketplace listing URL as the item's own identity.
  const structuredData = {
    "@context": "https://schema.org",
    "@type": "Product",
    name: `${site.niche} backlink placement`,
    category: site.niche,
    url: `${siteUrl}/browse/${site.id}`,
    ...(site.price_amount != null
      ? {
          offers: {
            "@type": "Offer",
            priceCurrency: "BDT",
            price: site.price_amount,
            availability: "https://schema.org/InStock",
            url: `${siteUrl}/browse/${site.id}`,
          },
        }
      : {}),
    ...(dr != null
      ? {
          additionalProperty: {
            "@type": "PropertyValue",
            name: "Domain Rating",
            value: dr,
          },
        }
      : {}),
  };

  return (
    <>
      <JsonLd data={structuredData} />
      <JsonLd data={breadcrumbSchema([{ name: "Home", path: "/" }, { name: "Browse", path: "/browse" }, { name: `${site.niche} backlink placement`, path: `/browse/${site.id}` }])} />
      <SiteDetailClient id={id} signupOpen={(await getSiteSettingsCached()).signup_open === "on"} />
    </>
  );
}
