import { NextResponse } from "next/server";
import { z } from "zod";
import { requireAdmin } from "@/lib/require-admin";

/**
 * Delete a user (Batch D part 3: AdminBolt PostgreSQL only, 503 with
 * no DATABASE_URL). There is no PATCH here and none is added: no admin
 * route can set arbitrary profile columns or change an existing
 * user's role. deleteUserPg re-checks the acting admin (role, not
 * banned/suspended) inside the transaction, locks the target, and
 * commits the admin_logs row with the better-auth user + profile
 * deletion; an FK violation (orders/listings still referencing the
 * user) rolls the whole thing back and answers 409, as before, but
 * without the raw database message the old route echoed.
 */
export async function DELETE(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const check = await requireAdmin();
  if ("error" in check) return NextResponse.json({ error: check.error.message }, { status: check.error.status });
  if (!process.env.DATABASE_URL) {
    return NextResponse.json({ error: "User deletion is temporarily unavailable." }, { status: 503 });
  }
  const { id: targetId } = await params;
  if (!z.string().uuid().safeParse(targetId).success) {
    return NextResponse.json({ error: "User not found" }, { status: 404 });
  }
  if (targetId === check.adminId) {
    return NextResponse.json({ error: "You can't delete your own admin account." }, { status: 400 });
  }

  const { MoneyError } = await import("@/lib/db/admin-money");
  try {
    const { deleteUserPg } = await import("@/lib/db/admin-users");
    await deleteUserPg({ adminId: check.adminId, targetId });
  } catch (err) {
    if (err instanceof MoneyError) return NextResponse.json({ error: err.message }, { status: err.status });
    return NextResponse.json(
      { error: "Could not delete this user. If they have orders or listings, ban them instead — deleting could break records those depend on." },
      { status: 409 }
    );
  }
  return NextResponse.json({ ok: true });
}
