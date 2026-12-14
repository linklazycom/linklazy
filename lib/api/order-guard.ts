import { NextResponse } from "next/server";
import { getGuardUser, type GuardUser } from "@/lib/auth/guard";

/**
 * Shared gate for the order / dispute API routes (Batch C part 1).
 * pg-free at import time: identity comes from getGuardUser() first
 * (better-auth when AUTH_PG=on — these routes used to call
 * supabase.auth.getUser() before any PG branch, so PG users 401'd),
 * then the DB_WRITES flag. Production runs the flags on; with writes
 * off the routes answer 503 rather than falling back to Supabase,
 * which would split order/money state across two databases now that
 * reads and auth are on PG.
 *
 * Banned/suspended accounts cannot write orders at all (the dashboard
 * layout already blocks them; this closes the direct-API path).
 * Ownership itself is re-checked against the locked row in
 * lib/db/orders.ts / lib/db/money/orders.ts — never from client ids.
 */
export async function requireOrderUser(options?: {
  /** Payment routes: the old Supabase check was user.email_confirmed_at. */
  emailVerified?: boolean;
  admin?: boolean;
}): Promise<{ user: GuardUser } | { response: NextResponse }> {
  const { user } = await getGuardUser();
  if (!user) return { response: NextResponse.json({ error: "Not authenticated" }, { status: 401 }) };
  if (user.isBanned || user.isSuspended) {
    return { response: NextResponse.json({ error: "Your account cannot do this." }, { status: 403 }) };
  }
  if (options?.admin && user.role !== "admin") {
    return { response: NextResponse.json({ error: "Forbidden" }, { status: 403 }) };
  }
  if (options?.emailVerified && !user.emailVerified) {
    return {
      response: NextResponse.json(
        { error: "Please verify your email before paying for an order." },
        { status: 403 }
      ),
    };
  }
  if (!process.env.DATABASE_URL) {
    return { response: NextResponse.json({ error: "Orders are temporarily unavailable." }, { status: 503 }) };
  }
  return { user };
}

/**
 * MoneyError messages are written for the client; everything else
 * (raw DB / provider errors) becomes the caller's generic message.
 */
export async function orderErrorResponse(err: unknown, generic: string, status = 500): Promise<NextResponse> {
  const { MoneyError } = await import("@/lib/db/money/wallet");
  if (err instanceof MoneyError) {
    const message =
      err.code === "no_held_payment"
        ? "No held payment found for this order. Please contact support."
        : err.code === "zero_delta" || err.code === "insufficient_balance_or_user_not_found"
          ? generic
          : err.message;
    return NextResponse.json({ error: message }, { status: message === generic ? status : err.status });
  }
  return NextResponse.json({ error: generic }, { status });
}
