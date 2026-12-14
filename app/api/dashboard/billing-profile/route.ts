import { NextResponse } from "next/server";
import { getGuardUser } from "@/lib/auth/guard";

export const dynamic = "force-dynamic";

/**
 * The signed-in user's own billing profile (Batch B part 1): role and
 * wallet balance for the dashboard billing client, which previously
 * read `profiles` through the Supabase browser client.
 *
 * This is a purpose-built route, not a table proxy: it takes no input,
 * identity comes from getGuardUser() (better-auth in PG mode), and the
 * query is scoped to that user's id only. Banned/suspended accounts
 * get 403, matching the dashboard layout, which redirects them to
 * /suspended before the billing page can render.
 *
 * PG code is lazy-imported so the pg driver stays out of the route's
 * static bundle, matching the other migrated reads. There is no
 * Supabase fallback: production flags are on, and a fallback would
 * show a wallet balance the PG money writes no longer update.
 * DATABASE_URL is required.
 */
export async function GET() {
  const { user } = await getGuardUser();
  if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
  if (user.isBanned || user.isSuspended) {
    return NextResponse.json({ error: "Your account cannot use billing." }, { status: 403 });
  }

  try {
    const { dbDashboardProfile } = await import("@/lib/db/queries/dashboard");
    const profile = await dbDashboardProfile(user.id);
    if (!profile) {
      return NextResponse.json({ error: "Could not load your wallet." }, { status: 404 });
    }
    // Own wallet balance: never cache.
    return NextResponse.json(
      { role: profile.role, wallet_balance: profile.wallet_balance },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch {
    return NextResponse.json({ error: "Could not load your wallet." }, { status: 500 });
  }
}
