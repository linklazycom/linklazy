import { publicLimit } from "@/lib/public-limit";
import { NextResponse } from "next/server";
import { dbSearchApprovedSites } from "@/lib/db/queries/public";

/**
 * Lightweight autocomplete search across approved sites, on PostgreSQL
 * (Batch B). The query is tokenized on whitespace (each word must match
 * somewhere) and matched with ILIKE against the niche and the MASKED
 * domain only — the same fields a visitor already sees. The real domain
 * is never a predicate or a result field, so search cannot be used to
 * probe whether a masked listing is a specific site. LIKE wildcards in
 * the input are escaped in the query helper.
 */
export async function GET(request: Request) {
  const limited = publicLimit(request, "search", 90);
  if (limited) return limited;
  const { searchParams } = new URL(request.url);
  const q = searchParams.get("q")?.trim() ?? "";

  if (q.length < 2) return NextResponse.json({ results: [] });
  if (q.length > 100) {
    return NextResponse.json({ error: "Search text is too long." }, { status: 400 });
  }

  const words = q.split(/\s+/).filter(Boolean).slice(0, 5);
  try {
    return NextResponse.json({ results: await dbSearchApprovedSites(words, 8) });
  } catch {
    return NextResponse.json({ error: "Search is unavailable right now." }, { status: 500 });
  }
}
