import { NextResponse } from "next/server";
import { getGuardUser } from "@/lib/auth/guard";

export const dynamic = "force-dynamic";

/**
 * The signed-in user's own wallet balance, for client components that
 * need it (request-link form). Identity comes from getGuardUser()
 * (better-auth session + PG profile); the query is always scoped to
 * that user's id.
 *
 * AdminBolt PostgreSQL only: 503 with no DATABASE_URL, and a failed
 * or missing profile read is an error, never a made-up zero balance
 * (the caller leaves the balance unknown on a non-OK response).
 * Guests get 401.
 */
export async function GET() {
  const { user } = await getGuardUser();
  if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
  if (!process.env.DATABASE_URL) {
    return NextResponse.json({ error: "Wallet balance is temporarily unavailable." }, { status: 503 });
  }

  try {
    const { dbDashboardProfile } = await import("@/lib/db/queries/dashboard");
    const profile = await dbDashboardProfile(user.id);
    if (!profile) return NextResponse.json({ error: "Profile not found" }, { status: 404 });
    return NextResponse.json({ wallet_balance: profile.wallet_balance });
  } catch {
    return NextResponse.json({ error: "Could not load wallet balance." }, { status: 500 });
  }
}
