import { NextResponse } from "next/server";
import { getGuardUser } from "@/lib/auth/guard";

export const dynamic = "force-dynamic";

// Per-viewer dashboard data: never shared, never cached.
const HEADERS = { "Cache-Control": "private, no-store" };

/**
 * Exchange candidates for the dashboard site-matches page: the site
 * for its owner or a non-banned admin, and the best 15 approved,
 * exchange-accepting listings with domains masked unless the viewer
 * owns, unlocked, or administers them. Sending a proposal keeps its
 * existing write route (Batch C).
 * Purpose-built Batch B read route, not a table proxy: identity comes
 * from getGuardUser() (better-auth in PG mode) and
 * lib/db/queries/dashboard-client.ts applies the ownership and masking
 * rules explicitly. Signed out is 401; missing, malformed and someone
 * else's rows are all the same 404. PG code is lazy-imported so the pg
 * driver stays out of the route's static bundle, matching the other
 * migrated reads. There is no Supabase fallback: production flags are
 * on. DATABASE_URL is required.
 */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const { user } = await getGuardUser();
  if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401, headers: HEADERS });

  try {
    const { dbSiteMatches } = await import("@/lib/db/queries/dashboard-client");
    const data = await dbSiteMatches(id, user);
    if (!data) return NextResponse.json({ error: "Site not found" }, { status: 404, headers: HEADERS });
    return NextResponse.json(data, { headers: HEADERS });
  } catch {
    return NextResponse.json({ error: "Could not load exchange partners." }, { status: 500, headers: HEADERS });
  }
}
