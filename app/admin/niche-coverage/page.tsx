import { getGuardUser } from "@/lib/auth/guard";
import { listingCategoriesForNiche, NICHES } from "@/lib/niches";
import { NICHE_KEYWORDS } from "@/lib/niche-keywords";
import { MetricChip } from "@/components/ui/metric-chip";

/**
 * Helps catch the exact bug we hit with birdever.com/crowadvice.com:
 * a niche with too few/too-narrow keywords silently produces bad or
 * zero scan matches. This page surfaces that before a buyer complains.
 */
export default async function NicheCoveragePage() {
  const { user } = await getGuardUser();
  if (!user) return null;

  // Batch E4c: AdminBolt PG only (lazy import), admin role re-checked in
  // PG. Approved counts are a real GROUP BY count — the old page fetched
  // one row per site and counted in JS, truncated at 1,000 rows. Weak
  // scans are the last 30 failed or under-40%-confidence buyer scans.
  const { dbAdminNicheCoverage } = await import("@/lib/db/articles-tools");
  const coverage = await dbAdminNicheCoverage(user);
  if (!coverage) return null;
  const { countByNiche, weakScans } = coverage;

  return (
    <div>
      <h1 className="mb-2 font-display text-2xl font-medium">Niche keyword coverage</h1>
      <p className="mb-6 text-sm text-muted">
        Keyword-based site scanning only works as well as the dictionary in{" "}
        <code>lib/niche-keywords.ts</code>. Niches with very few keywords, or with zero approved
        sites, are the ones most likely to produce bad or empty scan results for buyers. Listing
        categories differ from detector niche names, so counts below follow the explicit mapping
        in <code>lib/niches.ts</code> — a niche with no mapped category honestly matches nothing.
      </p>

      <h2 className="mb-3 font-display text-lg font-medium">Coverage by niche</h2>
      <div className="mb-8 overflow-x-auto rounded-chip border border-line bg-white">
        <table className="w-full text-sm">
          <thead className="border-b border-line bg-canvas text-left text-muted">
            <tr>
              <th className="px-4 py-2">Niche</th>
              <th className="px-4 py-2">Keywords in dictionary</th>
              <th className="px-4 py-2">Mapped listing categories</th>
              <th className="px-4 py-2">Approved sites (mapped)</th>
              <th className="px-4 py-2">Flag</th>
            </tr>
          </thead>
          <tbody>
            {NICHES.map((niche) => {
              const kwCount = NICHE_KEYWORDS[niche]?.length ?? 0;
              const categories = listingCategoriesForNiche(niche);
              const siteCount = categories.reduce((sum, c) => sum + (countByNiche[c] ?? 0), 0);
              const thin = kwCount < 8;
              const empty = siteCount === 0;
              return (
                <tr key={niche} className="border-b border-line last:border-0">
                  <td className="px-4 py-2 font-medium">{niche}</td>
                  <td className="px-4 py-2">{kwCount}</td>
                  <td className="px-4 py-2">
                    {categories.length
                      ? categories.map((c) => `${c} (${countByNiche[c] ?? 0})`).join(", ")
                      : "— none yet —"}
                  </td>
                  <td className="px-4 py-2">{siteCount}</td>
                  <td className="px-4 py-2">
                    {thin && (
                      <MetricChip label="" value="Thin keyword list" tone="price" />
                    )}
                    {categories.length === 0 ? (
                      <MetricChip label="" value="No mapped category" tone="default" />
                    ) : (
                      empty && <MetricChip label="" value="No approved sites" tone="default" />
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <h2 className="mb-3 font-display text-lg font-medium">
        Recent weak/failed scans (last 30)
      </h2>
      <p className="mb-3 text-sm text-muted">
        Failed scans, or matches under 40% confidence — check the URL and consider adding its
        obvious topic words to that niche&apos;s keyword list.
      </p>
      <div className="space-y-2">
        {weakScans.map((s) => (
          <div key={s.id} className="rounded-chip border border-line bg-white p-3 text-sm">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-mono">{s.url}</span>
              <span className="text-muted">{new Date(s.created_at).toLocaleDateString()}</span>
            </div>
            <p className="mt-1 text-muted">
              {s.status === "failed"
                ? `Failed — ${s.error_message ?? "no niche detected"}`
                : `Detected: ${s.detected_niche} (${s.confidence}% confidence)`}
            </p>
          </div>
        ))}
        {!weakScans.length && (
          <p className="text-sm text-muted">No weak or failed scans recently — good sign.</p>
        )}
      </div>
    </div>
  );
}
