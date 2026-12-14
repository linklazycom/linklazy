import { NextResponse } from "next/server";
import { getGuardUser } from "@/lib/auth/guard";

export const dynamic = "force-dynamic";

// Per-viewer dashboard data: never shared, never cached.
const HEADERS = { "Cache-Control": "private, no-store" };

/**
 * Bulk-order review for the dashboard bulk-order page: the approved
 * listings named in ?ids= (domains masked unless the viewer owns,
 * unlocked, or administers them) and the viewer's own wallet balance.
 * Placing the orders keeps its existing write routes (Batch C).
 * Purpose-built Batch B read route, not a table proxy: identity comes
 * from getGuardUser() (better-auth in PG mode) and
 * lib/db/queries/dashboard-client.ts applies the ownership and masking
 * rules explicitly. Signed out is 401; missing, malformed and someone
 * else's rows are all the same 404. PG code is lazy-imported so the pg
 * driver stays out of the route's static bundle, matching the other
 * migrated reads. There is no Supabase fallback: production flags are
 * on. DATABASE_URL is required.
 */
export async function GET(request: Request) {
  const { user } = await getGuardUser();
  if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401, headers: HEADERS });

  const ids = (new URL(request.url).searchParams.get("ids") ?? "").split(",").filter(Boolean);
  try {
    const { dbBulkOrderReview } = await import("@/lib/db/queries/dashboard-client");
    const data = await dbBulkOrderReview(ids, user);
    if (!data) return NextResponse.json({ error: "Bulk order not found" }, { status: 404, headers: HEADERS });
    return NextResponse.json(data, { headers: HEADERS });
  } catch {
    return NextResponse.json({ error: "Could not load the selected sites." }, { status: 500, headers: HEADERS });
  }
}
