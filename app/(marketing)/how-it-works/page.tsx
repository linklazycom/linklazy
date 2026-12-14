import type { Metadata } from "next";
import { Route } from "lucide-react";
import Link from "next/link";
import { PageHero } from "@/components/marketing/page-hero";
import { JsonLd } from "@/components/seo/json-ld";
import { breadcrumbSchema } from "@/lib/seo";
import { getFlags } from "@/lib/feature-flags";

export const metadata: Metadata = {
  alternates: { canonical: "/how-it-works" },
  title: "How LinkLazy works: escrow backlink orders",
  description: "How buying and selling backlinks works on LinkLazy: browse listings, exchange or pay, proof of the live link, and escrow released only after the buyer confirms.",
  openGraph: {
    type: "website",
    url: "/how-it-works",
    title: "How LinkLazy works | LinkLazy",
    description: "Browse listings, exchange or pay, proof of the live link, and escrow released only after the buyer confirms.",
  },
};

// Signup switch read per revalidation (fails closed), so the beta note
// below disappears on its own when the owner opens registration.
export const revalidate = 300;

const STEPS = [
  {
    title: "List or browse",
    body: "Sellers list a site with its metrics; listings are reviewed and approved before they appear, and sellers are shown as \u201cVerified Seller\u201d without personal details. Buyers browse listings filtered by niche, DA, price, and link type.",
  },
  {
    title: "Request a link",
    body: "Buyers either propose a direct exchange (listing their own site) or pay for placement — the seller sets which options each site accepts, and paid placements start at $25. Pay-Per-View is separate: a seller-set wallet charge to unlock a listing\u2019s full details before ordering, not a charge for traffic.",
  },
  {
    title: "Delivery & proof",
    body: "The seller places the link within the agreed turnaround time and submits the live URL as proof. LinkLazy also requests an archive snapshot of that page where possible.",
  },
  {
    title: "Confirm & release",
    body: "The buyer confirms the link is live and correct. For paid orders the money is held by LinkLazy in escrow and released to the seller at that point — not before. The Terms explain the release and refund conditions.",
  },
  {
    title: "Review",
    body: "Both sides leave a review, building the trust signals that help future buyers and sellers make faster decisions.",
  },
];

export default async function HowItWorksPage() {
  const { signup_open: signupOpen } = await getFlags(["signup_open"]);
  return (
    <main>
      <JsonLd data={breadcrumbSchema([{ name: "Home", path: "/" }, { name: "How it works", path: "/how-it-works" }])} />
      <PageHero
        eyebrow="The full flow"
        eyebrowIcon={Route}
        title="How it works"
        description="From listing to a confirmed, paid-out link, in five steps."
      />

      <div className="mx-auto max-w-2xl px-6 py-16">
        <ol className="space-y-8">
          {STEPS.map((step, i) => (
            <li key={step.title} className="flex gap-4">
              <span aria-hidden="true" className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-brand-gradient font-display text-sm font-semibold text-white shadow-sm">
                {i + 1}
              </span>
              <div>
                <h2 className="mb-1 font-medium text-ink">{step.title}</h2>
                <p className="text-sm leading-relaxed text-muted">{step.body}</p>
              </div>
            </li>
          ))}
        </ol>
        <p className="mt-12 text-sm text-muted">
          {signupOpen ? "Ready when you are." : "LinkLazy is in beta and new signups are temporarily closed; listings and the free tools stay open to everyone."}{" "}
          <Link href="/browse" className="text-brand-violet underline">Browse listings</Link>,{" "}
          <Link href="/getting-started" className="text-brand-violet underline">read getting started</Link>, or{" "}
          <Link href="/trust" className="text-brand-violet underline">see how payment protection works</Link>.
        </p>
      </div>
    </main>
  );
}
