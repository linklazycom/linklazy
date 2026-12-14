/**
 * The facts about the business behind LinkLazy, in ONE place (Batch 17B). The About page, the footer, the legal pages and the
 * structured data all read from here, so a correction is made once. Only facts the owner supplied are written here:
 * add nothing that cannot be proven (no team names, awards, user counts or registrations that are not real).
 */
export const BUSINESS = {
  brandName: "LinkLazy",
  legalName: "LinkLazy LLC",
  email: "hi@linklazy.com",
  /** The year the company was established (the owner's statement). */
  companyEstablished: 2014,
  /** The year this marketplace website started operating (the owner's statement). */
  websiteStarted: 2026,
  // Batch H: city/region/country only. The owner has not supplied a
  // street address or postal code, so neither is published anywhere
  // (the earlier placeholder street/postal pair was removed, not
  // replaced with an invented one). Add them here only when confirmed.
  address: {
    locality: "Bronx",
    region: "NY",
    countryCode: "US",
    countryName: "USA",
  },
} as const;

/** The location as one line ("Bronx, NY, USA"), e.g. for the About page. No street or postal code: none is confirmed. */
export function formatAddress(a: typeof BUSINESS.address = BUSINESS.address): string {
  return `${a.locality}, ${a.region}, ${a.countryName}`;
}

/** schema.org Organization for the site, built only from the facts above. */
export function organizationSchema(siteUrl: string) {
  const a = BUSINESS.address;
  return {
    "@context": "https://schema.org",
    "@type": "Organization",
    name: BUSINESS.brandName,
    legalName: BUSINESS.legalName,
    url: siteUrl,
    logo: `${siteUrl}/logo.png`,
    email: BUSINESS.email,
    foundingDate: String(BUSINESS.companyEstablished),
    description: "A vetted marketplace for exchanging and buying backlinks between verified sites.",
    // Locality-level only: schema.org PostalAddress without
    // streetAddress/postalCode, matching the confirmed facts above.
    address: {
      "@type": "PostalAddress",
      addressLocality: a.locality,
      addressRegion: a.region,
      addressCountry: a.countryCode,
    },
    contactPoint: { "@type": "ContactPoint", contactType: "customer support", email: BUSINESS.email },
  };
}

/** "© 2026 LinkLazy LLC" for the footer. */
export function copyrightLine(year: number): string {
  return `© ${year} ${BUSINESS.legalName}. All rights reserved.`;
}
