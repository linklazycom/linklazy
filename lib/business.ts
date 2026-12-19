/**
 * The facts about the business behind LinkLazy, in ONE place (Batch 17B). The About page, the footer, the legal pages and the
 * structured data all read from here, so a correction is made once. Only facts the owner supplied are written here:
 * add nothing that cannot be proven (no team names, awards, user counts or registrations that are not real).
 */
export const BUSINESS = {
  brandName: "LinkLazy",
  legalName: "PinMentor LLC",
  email: "hi@linklazy.com",
  /** PinMentor LLC was established in February 2026 (the owner's statement, 2026-12-19). */
  companyEstablished: 2026,
  companyEstablishedLabel: "February 2026",
  foundingDate: "2026-02",
  /** The year this marketplace website started operating (the owner's statement). */
  websiteStarted: 2026,
  // PinMentor LLC address (owner decision 2026-12-19), exactly as in
  // the Stripe business details.
  address: {
    street: "1209 Mountain RD PL NE STE R" as string | null,
    postalCode: "87110" as string | null,
    locality: "Albuquerque",
    region: "NM",
    countryCode: "US",
    countryName: "USA",
  },
} as const;

/** The address as one line, e.g. for the About page. Street/postal appear only once confirmed. */
export function formatAddress(a: typeof BUSINESS.address = BUSINESS.address): string {
  const parts = [a.street, a.locality, a.postalCode ? `${a.region} ${a.postalCode}` : a.region, a.countryName];
  return parts.filter(Boolean).join(", ");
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
    foundingDate: BUSINESS.foundingDate,
    description: "A vetted marketplace for exchanging and buying backlinks between verified sites.",
    address: {
      "@type": "PostalAddress",
      ...(a.street ? { streetAddress: a.street } : {}),
      addressLocality: a.locality,
      addressRegion: a.region,
      ...(a.postalCode ? { postalCode: a.postalCode } : {}),
      addressCountry: a.countryCode,
    },
    contactPoint: { "@type": "ContactPoint", contactType: "customer support", email: BUSINESS.email },
  };
}

/** "© 2026 PinMentor LLC" for the footer. */
export function copyrightLine(year: number): string {
  return `© ${year} ${BUSINESS.legalName}. All rights reserved.`;
}
