import { NextResponse } from "next/server";
import { getGuardUser } from "@/lib/auth/guard";

export const dynamic = "force-dynamic";

// Per-viewer dashboard data: never shared, never cached.
const HEADERS = { "Cache-Control": "private, no-store" };

/**
 * The viewer's own saved searches for the dashboard saved-searches
 * page, newest first. Deleting one keeps its existing write route
 * (Batch C).
 * Purpose-built Batch B read route, not a table proxy: identity comes
 * from getGuardUser() (better-auth in PG mode) and
 * lib/db/queries/dashboard-client.ts applies the ownership and masking
 * rules explicitly. Signed out is 401; missing, malformed and someone
 * else's rows are all the same 404. PG code is lazy-imported so the pg
 * driver stays out of the route's static bundle, matching the other
 * migrated reads. There is no Supabase fallback: production flags are
 * on. DATABASE_URL is required.
 */
export async function GET() {
  const { user } = await getGuardUser();
  if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401, headers: HEADERS });

  try {
    const { dbSavedSearches } = await import("@/lib/db/queries/dashboard-client");
    const data = await dbSavedSearches(user);
    if (!data) return NextResponse.json({ error: "Saved searches not found" }, { status: 404, headers: HEADERS });
    return NextResponse.json(data, { headers: HEADERS });
  } catch {
    return NextResponse.json({ error: "Could not load saved searches." }, { status: 500, headers: HEADERS });
  }
}
