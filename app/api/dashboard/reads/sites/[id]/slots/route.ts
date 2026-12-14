import { NextResponse } from "next/server";
import { getGuardUser } from "@/lib/auth/guard";

export const dynamic = "force-dynamic";

// Per-viewer dashboard data: never shared, never cached.
const HEADERS = { "Cache-Control": "private, no-store" };

/**
 * Link slots for the dashboard site-slots page: the site's domain and
 * slots for its owner or a non-banned admin. Slot writes keep their
 * existing routes (Batch C).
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
    const { dbSiteSlots } = await import("@/lib/db/queries/dashboard-client");
    const data = await dbSiteSlots(id, user);
    if (!data) return NextResponse.json({ error: "Site not found" }, { status: 404, headers: HEADERS });
    return NextResponse.json(data, { headers: HEADERS });
  } catch {
    return NextResponse.json({ error: "Could not load link slots." }, { status: 500, headers: HEADERS });
  }
}
