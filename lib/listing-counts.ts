import type { SupabaseClient } from "@supabase/supabase-js";
import { isDbReadsEnabled } from "@/lib/db/flag";

const PAGE_SIZE = 1000;

/**
 * Approved-listing counts must not be derived from a single PostgREST
 * response: Supabase caps a response at 1,000 rows, which previously made
 * the homepage and niche directory stop at exactly 1,000 listings.
 * Page through the niche column until a short page comes back so totals
 * rise and fall with the approved inventory.
 */
export async function getApprovedListingCounts(supabase: SupabaseClient) {
  if (isDbReadsEnabled()) {
    try { const { dbApprovedListingCounts } = await import("@/lib/db/queries/public"); return await dbApprovedListingCounts(); } catch { /* fall through to Supabase */ }
  }
  const nicheCounts = new Map<string, number>();
  let total = 0;

  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await supabase
      .from("sites_public")
      .select("niche")
      .eq("status", "approved")
      .order("id", { ascending: true })
      .range(from, from + PAGE_SIZE - 1);

    if (error || !data?.length) break;

    for (const row of data) {
      const niche = typeof row.niche === "string" ? row.niche.trim() : "";
      if (niche) nicheCounts.set(niche, (nicheCounts.get(niche) ?? 0) + 1);
      total += 1;
    }

    if (data.length < PAGE_SIZE) break;
  }

  return { total, nicheCounts };
}

export async function fetchAllApprovedSiteIds(supabase: SupabaseClient) {
  if (isDbReadsEnabled()) {
    try { const { dbApprovedSiteIds } = await import("@/lib/db/queries/public"); return await dbApprovedSiteIds(); } catch { /* fall through to Supabase */ }
  }
  const sites: { id: string; updated_at: string | null }[] = [];

  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await supabase
      .from("sites_public")
      .select("id, updated_at")
      .eq("status", "approved")
      .order("id", { ascending: true })
      .range(from, from + PAGE_SIZE - 1);

    if (error || !data?.length) break;
    sites.push(...data);
    if (data.length < PAGE_SIZE) break;
  }

  return sites;
}
