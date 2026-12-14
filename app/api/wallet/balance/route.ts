import { NextResponse } from "next/server";
import { getGuardUser } from "@/lib/auth/guard";
import { isDbReadsEnabled } from "@/lib/db/flag";

export const dynamic = "force-dynamic";

/**
 * The signed-in user's own wallet balance, for client components that
 * previously read profiles.wallet_balance through the Supabase browser
 * client (request-link form). Identity comes from getGuardUser(), so
 * better-auth/PG sessions are recognised when AUTH_PG is on; the query
 * is always scoped to that user's id (no RLS to lean on in PG).
 *
 * With DB_READS on this reuses the existing PG dashboard profile query
 * (lazy import, Supabase fallback on error, matching the dashboard
 * pages); with the flag off it is the same Supabase read as before.
 * Guests get 401 — callers treat that as "balance unknown".
 */
export async function GET() {
  const { user, supabase } = await getGuardUser();
  if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });

  if (isDbReadsEnabled()) {
    try {
      const { dbDashboardProfile } = await import("@/lib/db/queries/dashboard");
      const profile = await dbDashboardProfile(user.id);
      if (profile) return NextResponse.json({ wallet_balance: profile.wallet_balance });
    } catch {
      // Fall through to the Supabase read below.
    }
  }

  const { data } = await supabase
    .from("profiles")
    .select("wallet_balance")
    .eq("id", user.id)
    .single();

  return NextResponse.json({ wallet_balance: data?.wallet_balance ?? 0 });
}
