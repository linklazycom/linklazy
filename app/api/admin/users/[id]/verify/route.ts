import { NextResponse } from "next/server";
import { z } from "zod";
import { requireAdmin } from "@/lib/require-admin";

/**
 * Lets an admin manually mark a user's email as verified — for cases
 * where the confirmation email never arrived or landed in spam.
 * Batch D part 3: AdminBolt PostgreSQL only, 503 with no DATABASE_URL.
 * verifyUserEmailPg re-checks the acting admin (role, not
 * banned/suspended) inside the transaction, flips the better-auth
 * "user".email_verified column (lib/auth/schema.ts) and writes
 * admin_logs with it; no such auth user is a 404. Idempotent: verifying
 * an already-verified user succeeds again.
 */
export async function POST(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const check = await requireAdmin();
  if ("error" in check) return NextResponse.json({ error: check.error.message }, { status: check.error.status });
  if (!process.env.DATABASE_URL) {
    return NextResponse.json({ error: "This action is temporarily unavailable." }, { status: 503 });
  }
  const { id: targetId } = await params;
  if (!z.string().uuid().safeParse(targetId).success) {
    return NextResponse.json({ error: "User not found" }, { status: 404 });
  }

  const { MoneyError } = await import("@/lib/db/admin-money");
  try {
    const { verifyUserEmailPg } = await import("@/lib/db/admin-users");
    const emailConfirmedAt = await verifyUserEmailPg({ adminId: check.adminId, targetId });
    if (!emailConfirmedAt) return NextResponse.json({ error: "User not found" }, { status: 404 });
    return NextResponse.json({ ok: true, emailConfirmedAt });
  } catch (err) {
    if (err instanceof MoneyError) return NextResponse.json({ error: err.message }, { status: err.status });
    return NextResponse.json({ error: "Could not verify this user. Please try again." }, { status: 500 });
  }
}
