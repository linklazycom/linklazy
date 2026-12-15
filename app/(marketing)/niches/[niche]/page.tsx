import { safeDecode } from "@/lib/seo";
import Link from "next/link";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { MetricChip } from "@/components/ui/metric-chip";
import { Button } from "@/components/ui/button";
import { maskDomain } from "@/lib/mask-domain";
import { Pagination } from "@/components/ui/pagination";
import { getSiteSettings } from "@/lib/site-settings";
import { dbNicheSites } from "@/lib/db/queries/browse";

const PAGE_SIZE = 24;

export async function generateMetadata({
  params,
}: {
  params: Promise<{ niche: string }>;
}): Promise<Metadata> {
  const { niche } = await params;
  const label = safeDecode(niche)?.trim() ?? "";
  if (!label) return { robots: { index: false, follow: false } };
  return {
    title: `${capitalize(label)} Backlink Exchange Sites`,
    description: `Browse reviewed, approved ${label} niche sites available for backlink exchange or paid placement, with metrics and pricing on each listing.`,
    alternates: { canonical: `/niches/${encodeURIComponent(label.toLowerCase())}` },
  };
}

function capitalize(s: string): string {
  return s.replace(/\b\w/g, (c) => c.toUpperCase());
}

export default async function NicheLandingPage({
  params,
  searchParams,
}: {
  params: Promise<{ niche: string }>;
  searchParams: Promise<{ page?: string }>;
}) {
  const { niche } = await params;
  // Broken % sequences are a 404, not a crash; % and _ in the text must not act as wildcards (else /niches/% would list everything).
  const label = safeDecode(niche)?.trim() ?? "";
  if (!label || label.length > 200) notFound();

  const { page: pageParam } = await searchParams;
  const currentPage = Math.min(10_000, Math.max(1, Math.floor(Number(pageParam)) || 1));
  // Approved listings only, masked domains, from PostgreSQL (Batch B;
  // dbNicheSites escapes LIKE wildcards in the label).
  const [{ sites, totalCount }, settings] = await Promise.all([
    dbNicheSites(label, currentPage, PAGE_SIZE),
    getSiteSettings(),
  ]);
  // Fail closed, exactly like /register: only an explicit "on" opens signup.
  const signupOpen = settings.signup_open === "on";
  const totalPages = Math.max(1, Math.ceil((totalCount ?? 0) / PAGE_SIZE));

  if (!totalCount) notFound();

  return (
    <main className="mx-auto max-w-5xl px-6 py-16">
      <p className="mb-2 font-mono text-xs uppercase tracking-widest text-brand-violet">
        <Link href="/niches" className="hover:underline">
          Directory
        </Link>{" "}
        / {capitalize(label)}
      </p>
      <h1 className="mb-2 font-display text-3xl font-medium">
        {capitalize(label)} backlink exchange sites
      </h1>
      <p className="mb-10 max-w-xl text-muted">
        {(totalCount ?? 0).toLocaleString("en-US")} approved {label} site{totalCount !== 1 ? "s" : ""} available for
        exchange or paid placement.
      </p>

      <div className="space-y-3">
        {(sites ?? []).map((site) => (
          <div key={site.id} className="rounded-chip border border-line bg-white p-4">
            <div className="mb-2 flex items-center justify-between">
              <span className="font-mono font-medium">{maskDomain(site.domain)}</span>
              {site.accepts_exchange && <MetricChip label="Exchange" value="Available" tone="verified" />}
            </div>
            <div className="mb-3 flex flex-wrap gap-2">
              {site.da != null && <MetricChip label="DA" value={site.da} />}
              {site.dr != null && <MetricChip label="DR" value={site.dr} />}
              {site.organic_traffic != null && (
                <MetricChip label="Traffic" value={`${new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 }).format(site.organic_traffic)}/mo`} />
              )}
              {site.price_amount != null && (
                <MetricChip label="Price" value={site.price_amount} tone="price" />
              )}
              <MetricChip label="Type" value={site.link_type} />
            </div>
            <Link href={`/browse/${site.id}`}>
              <Button size="sm" variant="secondary">
                View Site
              </Button>
            </Link>
          </div>
        ))}
      </div>

      <Pagination currentPage={currentPage} totalPages={totalPages} basePath={`/niches/${encodeURIComponent(label.toLowerCase())}`} params={{}} />

      <div className="mt-10 rounded-chip border border-line bg-white p-6 text-center">
        <p className="mb-3 text-sm text-muted">
          {signupOpen
            ? `Have a ${label} site? List it and start receiving exchange or paid link requests.`
            : "Public signup opens at launch. Questions in the meantime? Contact us."}
        </p>
        <Link href={signupOpen ? "/register" : "/support"}>
          <Button>{signupOpen ? "List your site" : "Contact us"}</Button>
        </Link>
      </div>
    </main>
  );
}
