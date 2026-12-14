import { NextResponse } from "next/server";
import { getGuardUser } from "@/lib/auth/guard";

export const dynamic = "force-dynamic";

/**
 * Listing detail for the public and dashboard detail clients
 * (Batch A part 2): one listing, its Verified Seller card, seller
 * reviews, and the viewer's own wallet / unlock state, all from
 * AdminBolt PostgreSQL.
 *
 * This is a purpose-built route, not a table proxy: the only input is
 * the listing id, identity comes from getGuardUser() (better-auth in
 * PG mode), and lib/db/queries/site-detail.ts applies the visibility
 * and masking rules explicitly — real domain/URL only for an active
 * unlock, the owner, or a non-banned admin; no real seller name.
 * Signed-out visitors get the locked public payload.
 *
 * PG code is lazy-imported so the pg driver stays out of the route's
 * static bundle, matching the other migrated reads. There is no
 * Supabase fallback: production flags are on, and a fallback would
 * read unlock/wallet state from the database the PG unlock no longer
 * writes. DATABASE_URL is required.
 */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const { user } = await getGuardUser();

  try {
    const { dbSiteDetail } = await import("@/lib/db/queries/site-detail");
    const detail = await dbSiteDetail(
      id,
      user ? { id: user.id, role: user.role, isBanned: user.isBanned } : null
    );
    if (!detail) {
      return NextResponse.json({ error: "Listing not found" }, { status: 404 });
    }
    // Wallet balance and unlock state are per-viewer: never cache.
    return NextResponse.json(detail, { headers: { "Cache-Control": "no-store" } });
  } catch {
    return NextResponse.json({ error: "Could not load this listing." }, { status: 500 });
  }
}
