import { JsonLd } from "@/components/seo/json-ld";
import Link from "next/link";
import Image from "next/image";
import {
  ShieldCheck,
  BarChart3,
  Lock,
  Wallet,
  Layers,
  Repeat,
  Sparkles,
  ArrowRight,
  LayoutGrid,
  Newspaper,
  Compass,
  Rocket,
  TrendingUp,
  Check,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { MetricChip } from "@/components/ui/metric-chip";
import { SiteCard, type SiteCardData } from "@/components/sites/site-card";
import { ArticleCardGrid } from "@/components/blog/article-card-grid";
import { searchPexelsPhoto } from "@/lib/pexels";
import { maskDomain } from "@/lib/mask-domain";
import { dbBlogArticlesList, dbFreshApprovedSites } from "@/lib/db/queries/public";
import { getApprovedListingCounts } from "@/lib/listing-counts";
import { getSiteSettingsCached } from "@/lib/site-settings";
import { listingUsdToBdt } from "@/lib/pricing";

export const metadata = { alternates: { canonical: "/" } };

const FEATURES = [
  {
    title: "Reviewed before it appears",
    body: "Listings are reviewed and approved before they show in the marketplace. A listing is only ownership-verified where the seller has actually completed a control check — a meta tag, DNS record, or file check — so approval alone is never presented as proof of ownership.",
    icon: ShieldCheck,
    tint: "blue",
  },
  {
    title: "Metrics you can trust",
    body: "The DR badge says which number you are looking at: Ahrefs-verified where we have checked it, and clearly labelled unverified where it is still the seller's own figure.",
    icon: BarChart3,
    tint: "violet",
  },
  {
    title: "Escrow-protected orders",
    body: "Payment is held until you confirm the link is live and correct — never released blind.",
    icon: Lock,
    tint: "magenta",
  },
  {
    title: "Pay for what performs",
    body: "Pay-Per-View lets a buyer unlock a listing's full details from their wallet for the seller-set view price, before placing an order.",
    icon: Wallet,
    tint: "signal",
  },
  {
    title: "Built for real campaigns",
    body: "Select several approved sites, review the batch, and check out once — no repeating the same flow ten times.",
    icon: Layers,
    tint: "amber",
  },
  {
    title: "Trade or transact, your call",
    body: "Exchange links directly with a relevant site at no cost, or place a paid order when a straight trade doesn't fit.",
    icon: Repeat,
    tint: "blue",
  },
];

const TINTS: Record<string, { bg: string; text: string }> = {
  blue: { bg: "bg-[#EAF1FF]", text: "text-brand-blue" },
  violet: { bg: "bg-brand-soft", text: "text-brand-violet" },
  magenta: { bg: "bg-[#FBEAFE]", text: "text-brand-magenta" },
  signal: { bg: "bg-signal-soft", text: "text-signal" },
  amber: { bg: "bg-amber-soft", text: "text-amber" },
};

const STEPS = [
  {
    n: "1",
    title: "Browse or list",
    body: "Browse approved sites for free, or list your own in a few minutes — no cost to get approved.",
  },
  {
    n: "2",
    title: "Exchange or order",
    body: "Trade links directly with a relevant site, place a flat-fee order with escrow, or go Pay-Per-View.",
  },
  {
    n: "3",
    title: "Confirm delivery",
    body: "Payment releases to the seller only after you confirm the link is live and matches the order.",
  },
];

const USE_CASES = [
  {
    title: "Testing a new niche",
    body: "Start with a handful of relevant exchanges before committing real budget to a niche you haven't worked in yet.",
    icon: Compass,
    tint: "blue",
    bullets: ["No upfront cost — start with free exchanges", "Validate relevance before spending", "Scale up once it's working"],
  },
  {
    title: "Running a real campaign",
    body: "Bulk order across a shortlist of approved sites in one checkout, then track the whole batch from a single dashboard view.",
    icon: Rocket,
    tint: "violet",
    bullets: ["Bulk-select across approved listings", "One checkout for the whole batch", "Track every order from one dashboard"],
  },
  {
    title: "Inspect before you order",
    body: "Set a Pay-Per-View price for unlocking your listing's full details, so serious buyers can inspect the site before ordering.",
    icon: TrendingUp,
    tint: "signal",
    bullets: ["Seller sets the unlock price", "Charged from the buyer wallet", "Full details shown after unlock"],
  },
];

const FAQS = [
  {
    q: "How is LinkLazy different from a regular backlink seller?",
    a: "Listings are reviewed and approved before they appear, and we do not blur what that means: a listing is only ownership-verified where the seller has completed a meta-tag, DNS, or file control check, and the DR badge distinguishes an Ahrefs-verified Domain Rating from a seller-reported one. Paid orders are escrow-protected, so funds only release once delivery is confirmed.",
  },
  {
    q: "Is it free to list my site?",
    a: "Yes, listing a site is always free. LinkLazy only takes a commission when you complete a paid order, and that rate drops automatically the more you sell in a month — 20% to start, down to 15% past $500 and 10% past $1,000 in that month's sales.",
  },
  {
    q: "What happens if a seller doesn't deliver?",
    a: "Escrow protects you — funds are only released once you confirm the link is live and correct. If there's a dispute, our moderation team reviews it before any payout.",
  },
  {
    q: "What's the difference between flat-fee and Pay-Per-View pricing?",
    a: "Flat-fee is the fixed price of a placement order. Pay-Per-View is separate: it is the seller-set wallet charge to unlock and view a listing's full details before you decide whether to order.",
  },
  {
    q: "Can I exchange links without paying?",
    a: "Yes — many listings accept direct exchanges alongside or instead of paid placements. You can filter for exchange-only sites when browsing.",
  },
];

// No ISR/revalidate here on purpose (Batch H): this page's own data is
// public, but it renders inside layouts that personalise the HTML
// (session-aware header, geo currency, maintenance/signup settings --
// see app/layout.tsx), so caching the document would leak one
// visitor's header to others. The expensive parts are already bounded:
// the Pexels search revalidates daily, counts are SQL aggregates and
// settings are memoised per request.
export default async function HomePage() {
  const [heroPhoto, freshSites, listingCounts, articles, settings] = await Promise.all([
    searchPexelsPhoto("web analytics dashboard laptop"),
    // Real, changing marketplace content — freshly-approved listings, not
    // static copy. Gives the homepage something new for search engines to
    // crawl on every visit and links straight into individual /browse/[id]
    // pages, which helps those get indexed too. PostgreSQL, approved
    // only, domains masked and no seller name/avatar selected (Batch B).
    dbFreshApprovedSites(6),
    getApprovedListingCounts(),
    dbBlogArticlesList(4),
    getSiteSettingsCached(),
  ]);
  // Fail closed, exactly like /register: only an explicit "on" opens signup.
  const signupOpen = settings.signup_open === "on";
  // Illustrative sample price only (see the sample listing below): $40 at
  // the current rate, so it can never sit below the $25 placement floor
  // in lib/pricing.ts whatever bdt_per_usd is set to.
  const samplePlacementBdt = listingUsdToBdt(40, Number(settings.bdt_per_usd));

  const topNiches = [...listingCounts.nicheCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8);

  const faqSchema = {
    "@context": "https://schema.org",
    "@type": "FAQPage",
    mainEntity: FAQS.map((f) => ({
      "@type": "Question",
      name: f.q,
      acceptedAnswer: { "@type": "Answer", text: f.a },
    })),
  };

  return (
    <main>
      <JsonLd data={faqSchema} />

      {/* Hero */}
      <section className="relative overflow-hidden">
        <div className="pointer-events-none absolute inset-0">
          <div
            className="absolute -top-20 -left-20 h-[460px] w-[460px] rounded-full opacity-[0.20] blur-3xl"
            style={{ background: "#2C75FC" }}
          />
          <div
            className="absolute -top-10 right-0 h-[420px] w-[420px] rounded-full opacity-[0.18] blur-3xl"
            style={{ background: "#6D35F9" }}
          />
          <div
            className="absolute bottom-[-160px] left-1/3 h-[400px] w-[400px] rounded-full opacity-[0.16] blur-3xl"
            style={{ background: "#B23CFC" }}
          />
        </div>

        <div className="relative mx-auto grid max-w-6xl items-center gap-12 px-6 py-20 md:grid-cols-2 md:py-28">
          <div>
            <p className="mb-4 inline-flex items-center gap-1.5 rounded-full border border-brand-violet/20 bg-brand-soft px-3 py-1 font-mono text-xs uppercase tracking-widest text-brand-violet">
              <Sparkles className="h-3.5 w-3.5" />
              Reviewed backlink marketplace
            </p>
            <h1 className="font-display text-5xl font-medium leading-[1.08] tracking-tight md:text-6xl">
              Trade backlinks with sites whose numbers you can{" "}
              <span className="brand-gradient-text">actually check</span>.
            </h1>
            <p className="mt-6 max-w-xl text-lg text-muted">
              Every listing is reviewed and approved before it appears — and
              approval is not dressed up as more than it is: ownership is only
              verified where the seller completed a control check, and the DR
              badge labels Domain Rating Ahrefs-verified or seller-reported.
              Exchange links directly, pay a flat fee with escrow, or go
              Pay-Per-View.
            </p>
            <div className="mt-8 flex flex-wrap items-center gap-4">
              <Link href={signupOpen ? "/register" : "/browse"}>
                <Button size="lg">{signupOpen ? "List your site" : "Browse live listings"}</Button>
              </Link>
              <Link href="/browse">
                <Button size="lg" variant="secondary">
                  Browse sites
                  <ArrowRight className="ml-1.5 h-4 w-4" />
                </Button>
              </Link>
            </div>

            <div className="mt-8 flex flex-wrap items-center gap-x-6 gap-y-2 text-sm text-muted">
              <span className="inline-flex items-center gap-1.5">
                <ShieldCheck className="h-4 w-4 text-signal" />
                Reviewed listings
              </span>
              <span className="inline-flex items-center gap-1.5">
                <Lock className="h-4 w-4 text-brand-violet" />
                Escrow protected
              </span>
              <span className="inline-flex items-center gap-1.5">
                <BarChart3 className="h-4 w-4 text-brand-blue" />
                DR source labelled
              </span>
            </div>
          </div>

          <div className="relative">
            {heroPhoto && (
              <div className="relative aspect-[4/3] overflow-hidden rounded-chip shadow-xl ring-1 ring-brand-violet/10">
                <Image
                  src={heroPhoto.url}
                  alt={heroPhoto.alt}
                  fill
                  sizes="(min-width: 768px) 50vw, 100vw"
                  className="object-cover"
                  priority
                />
              </div>
            )}
            {/* Floating sample card — illustrative figures only, labelled as
                a sample so it cannot be read as a real listing. */}
            <div className="absolute -bottom-6 -left-6 hidden max-w-[240px] rounded-chip border border-line bg-white p-4 shadow-lg sm:block">
              <div className="mb-2 flex items-center gap-1.5 text-xs font-medium text-signal">
                <ShieldCheck className="h-3.5 w-3.5" />
                Sample listing
              </div>
              <div className="flex flex-wrap gap-1.5">
                <MetricChip label="DR" value="38" />
                <MetricChip label="Traffic" value="12.4K/mo" />
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* Sample listing */}
      <section className="mx-auto max-w-6xl px-6 pb-16">
        <div className="relative overflow-hidden rounded-chip border border-line bg-white p-8 shadow-sm">
          <div className="absolute inset-x-0 top-0 h-1 bg-brand-gradient" />
          <p className="mb-4 text-sm text-muted">
            <span className="font-medium text-ink">Sample only</span> — illustrative
            figures, not a real listing or an offer. A listing looks like this:
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <MetricChip label="DA" value="42" />
            <MetricChip label="DR" value="38" />
            <MetricChip label="Traffic" value="12.4K/mo" />
            <MetricChip label="Niche" value="Home & Garden" />
            <MetricChip label="Status" value="Approved" tone="verified" />
            <MetricChip label="Placement" value={samplePlacementBdt} tone="price" />
          </div>
        </div>
      </section>

      {/* Fresh listings — real, changing marketplace content */}
      {freshSites && freshSites.length > 0 && (
        <section className="mx-auto max-w-6xl px-6 pb-20">
          <div className="mb-8 flex flex-wrap items-end justify-between gap-3">
            <div>
              <h2 className="font-display text-2xl font-medium tracking-tight sm:text-3xl">
                Freshly listed sites
              </h2>
              <p className="mt-2 text-muted">Newest approved listings on the marketplace.</p>
            </div>
            <Link href="/browse" className="inline-flex items-center gap-1 text-sm font-medium text-brand-violet">
              Browse all sites
              <ArrowRight className="h-3.5 w-3.5" />
            </Link>
          </div>
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {(freshSites as SiteCardData[]).map((site) => (
              <SiteCard
                key={site.id}
                site={site}
                href={`/browse/${site.id}`}
                sellerTier={null}
                displayDomain={maskDomain(site.domain)}
                ctaLabel="View listing"
              />
            ))}
          </div>
        </section>
      )}

      {/* Popular niches — internal links into topically-matched listings */}
      {topNiches.length > 0 && (
        <section className="border-t border-line bg-paper">
          <div className="mx-auto max-w-6xl px-6 py-20">
            <div className="mx-auto mb-10 max-w-lg text-center">
              <p className="mb-3 inline-flex items-center gap-1.5 font-mono text-xs uppercase tracking-widest text-brand-violet">
                <LayoutGrid className="h-3.5 w-3.5" />
                Directory
              </p>
              <h2 className="font-display text-3xl font-medium tracking-tight">Popular niches</h2>
              <p className="mt-3 text-muted">Find sites that already talk to your audience.</p>
            </div>
            <div className="flex flex-wrap justify-center gap-2.5">
              {topNiches.map(([niche, count]) => (
                <Link
                  key={niche}
                  href={`/browse?niche=${encodeURIComponent(niche)}`}
                  className="inline-flex items-center gap-2 rounded-full border border-line bg-white px-4 py-2 text-sm transition-colors hover:border-brand-violet hover:text-brand-violet"
                >
                  {niche}
                  <span className="text-xs text-muted">{count}</span>
                </Link>
              ))}
            </div>
            <div className="mt-8 text-center">
              <Link
                href="/niches"
                className="inline-flex items-center gap-1 text-sm font-medium text-brand-violet"
              >
                See every niche
                <ArrowRight className="h-3.5 w-3.5" />
              </Link>
            </div>
          </div>
        </section>
      )}

      {/* Features */}
      <section className="border-t border-line bg-white">
        <div className="mx-auto max-w-6xl px-6 py-20">
          <div className="mx-auto mb-12 max-w-lg text-center">
            <h2 className="font-display text-3xl font-medium tracking-tight">
              See what has been checked — and what hasn&apos;t
            </h2>
            <p className="mt-3 text-muted">
              Built so you can move fast without trading away the diligence a
              real backlink deal deserves.
            </p>
          </div>
          <div className="grid gap-x-8 gap-y-10 md:grid-cols-3">
            {FEATURES.map((f) => {
              const Icon = f.icon;
              const tint = TINTS[f.tint];
              return (
                <div key={f.title}>
                  <div
                    className={`mb-4 flex h-11 w-11 items-center justify-center rounded-chip ${tint.bg} ${tint.text}`}
                  >
                    <Icon className="h-5 w-5" />
                  </div>
                  <p className="mb-2 font-display text-lg font-medium">{f.title}</p>
                  <p className="text-sm leading-relaxed text-muted">{f.body}</p>
                </div>
              );
            })}
          </div>
        </div>
      </section>

      {/* How it works */}
      <section className="mx-auto max-w-6xl px-6 py-20">
        <h2 className="mb-2 text-center font-display text-3xl font-medium tracking-tight">
          How it works
        </h2>
        <p className="mx-auto mb-12 max-w-md text-center text-muted">
          From browsing to a live link, in three steps.
        </p>
        <div className="grid gap-8 md:grid-cols-3">
          {STEPS.map((s, i) => (
            <div
              key={s.n}
              className="group relative rounded-chip border border-line bg-white p-6 transition-shadow hover:shadow-md"
            >
              <span className="brand-gradient-text font-display text-4xl font-semibold">
                {s.n}
              </span>
              <p className="mb-2 mt-3 font-display text-lg font-medium">{s.title}</p>
              <p className="text-sm leading-relaxed text-muted">{s.body}</p>
              {i < STEPS.length - 1 && (
                <ArrowRight className="absolute -right-4 top-1/2 hidden h-6 w-6 -translate-y-1/2 text-line md:block" />
              )}
            </div>
          ))}
        </div>
      </section>

      {/* Use cases */}
      <section className="border-t border-line bg-paper">
        <div className="mx-auto max-w-6xl px-6 py-20">
          <div className="mx-auto mb-12 max-w-lg text-center">
            <h2 className="font-display text-3xl font-medium tracking-tight">
              Whatever stage your link building is at
            </h2>
            <p className="mt-3 text-muted">
              The marketplace flexes to the goal, not the other way around.
            </p>
          </div>
          <div className="grid gap-6 md:grid-cols-3">
            {USE_CASES.map((u) => {
              const Icon = u.icon;
              const tint = TINTS[u.tint];
              return (
                <div
                  key={u.title}
                  className="rounded-chip bg-white p-6 shadow-sm ring-1 ring-line"
                >
                  <div
                    className={`mb-4 flex h-11 w-11 items-center justify-center rounded-chip ${tint.bg} ${tint.text}`}
                  >
                    <Icon className="h-5 w-5" />
                  </div>
                  <p className="mb-2 font-display text-base font-medium">{u.title}</p>
                  <p className="mb-4 text-sm leading-relaxed text-muted">{u.body}</p>
                  <ul className="space-y-1.5">
                    {u.bullets.map((b) => (
                      <li key={b} className="flex items-start gap-2 text-sm text-muted">
                        <Check className={`mt-0.5 h-3.5 w-3.5 shrink-0 ${tint.text}`} />
                        <span>{b}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              );
            })}
          </div>
        </div>
      </section>

      {/* Social proof */}
      <section className="border-t border-line bg-white">
        <div className="mx-auto max-w-6xl px-6 py-20 text-center">
          <p className="mb-10 font-mono text-xs uppercase tracking-widest text-muted">
            Built for people who actually check before they buy
          </p>
          <div className="grid gap-6 sm:grid-cols-3">
            <div className="rounded-chip border border-line p-6">
              <ShieldCheck className="mx-auto mb-2 h-6 w-6 text-brand-blue" />
              <p className="font-display text-3xl font-semibold text-brand-blue">
                {listingCounts.total > 0 ? listingCounts.total.toLocaleString("en-US") : "100%"}
              </p>
              <p className="mt-1 text-sm text-muted">
                {listingCounts.total > 0
                  ? "Approved listings live now"
                  : "Approved listings"}
              </p>
            </div>
            <div className="rounded-chip border border-line p-6">
              <Lock className="mx-auto mb-2 h-6 w-6 text-signal" />
              <p className="font-display text-3xl font-semibold text-signal">Escrow</p>
              <p className="mt-1 text-sm text-muted">Protected on every paid order</p>
            </div>
            <div className="rounded-chip border border-line p-6">
              <Sparkles className="mx-auto mb-2 h-6 w-6 text-amber" />
              <p className="font-display text-3xl font-semibold text-[#9A5B00]">Free</p>
              <p className="mt-1 text-sm text-muted">To browse and list your site</p>
            </div>
          </div>
        </div>
      </section>

      {/* From the blog */}
      {articles && articles.length > 0 && (
        <section className="border-t border-line bg-paper">
          <div className="mx-auto max-w-6xl px-6 py-20">
            <div className="mb-10 flex flex-wrap items-end justify-between gap-3">
              <div>
                <p className="mb-3 inline-flex items-center gap-1.5 font-mono text-xs uppercase tracking-widest text-brand-violet">
                  <Newspaper className="h-3.5 w-3.5" />
                  From the blog
                </p>
                <h2 className="font-display text-3xl font-medium tracking-tight">
                  Guides on link building &amp; organic growth
                </h2>
              </div>
              <Link href="/blog" className="inline-flex items-center gap-1 text-sm font-medium text-brand-violet">
                All articles
                <ArrowRight className="h-3.5 w-3.5" />
              </Link>
            </div>
            <ArticleCardGrid articles={articles} />
          </div>
        </section>
      )}

      {/* FAQ */}
      <section className="mx-auto max-w-3xl px-6 py-20">
        <h2 className="mb-10 text-center font-display text-3xl font-medium tracking-tight">
          Frequently asked questions
        </h2>
        <div className="flex flex-col divide-y divide-line">
          {FAQS.map((f) => (
            <div key={f.q} className="py-5 first:pt-0 last:pb-0">
              <h3 className="font-medium text-ink">{f.q}</h3>
              <p className="mt-1.5 text-sm leading-relaxed text-muted">{f.a}</p>
            </div>
          ))}
        </div>
      </section>

      {/* Final CTA */}
      <section className="relative mx-auto max-w-6xl overflow-hidden px-6 py-20 text-center">
        <div className="absolute inset-0 -z-10 bg-brand-gradient opacity-[0.06]" />
        <div
          className="pointer-events-none absolute left-1/2 top-0 -z-10 h-[300px] w-[600px] -translate-x-1/2 rounded-full opacity-[0.12] blur-3xl"
          style={{ background: "#6D35F9" }}
        />
        <h2 className="mb-3 font-display text-3xl font-medium tracking-tight">
          Ready to build cleaner backlinks?
        </h2>
        <p className="mx-auto mb-8 max-w-md text-muted">
          {signupOpen
            ? "Free to browse metrics. List your first site in a few minutes — no cost to get approved."
            : "Public signup opens at launch. Browse live listings and metrics in the meantime."}
        </p>
        <Link href={signupOpen ? "/register" : "/browse"}>
          <Button size="lg">
            {signupOpen ? "Get started" : "Browse listings"}
            <ArrowRight className="ml-1.5 h-4 w-4" />
          </Button>
        </Link>
      </section>
    </main>
  );
}
