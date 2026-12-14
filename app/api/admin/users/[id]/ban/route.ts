import { NextResponse } from "next/server";
import { z } from "zod";
import { requireAdmin } from "@/lib/require-admin";

const schema = z.object({
  banned: z.boolean(),
  reason: z.string().trim().max(500).nullish(),
});

/**
 * Ban / unban (Batch D part 3: AdminBolt PostgreSQL only, 503 with
 * no DATABASE_URL). setUserBannedPg re-checks the acting admin (role,
 * not banned/suspended) inside the transaction, locks the target
 * profile, sets the flag, deletes every better-auth session row on a
 * ban (immediate logout — session revocation is a plain PG delete),
 * and writes admin_logs in the same transaction. better-auth core has
 * no ban field, so login itself is not blocked at the auth layer; the
 * guards/layouts refuse a banned account. A real boolean is required
 * now, where the old route coerced any body value.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const admin = await requireAdmin();
  if ("error" in admin) return NextResponse.json({ error: admin.error.message }, { status: admin.error.status });
  if (!process.env.DATABASE_URL) {
    return NextResponse.json({ error: "This action is temporarily unavailable." }, { status: 503 });
  }
  const { id: targetId } = await params;
  if (!z.string().uuid().safeParse(targetId).success) {
    return NextResponse.json({ error: "User not found" }, { status: 404 });
  }
  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.flatten().fieldErrors }, { status: 400 });
  }
  if (targetId === admin.adminId && parsed.data.banned) {
    return NextResponse.json({ error: "You can't ban your own admin account." }, { status: 400 });
  }

  const { MoneyError } = await import("@/lib/db/admin-money");
  try {
    const { setUserBannedPg } = await import("@/lib/db/admin-users");
    await setUserBannedPg({ adminId: admin.adminId, targetId, banned: parsed.data.banned, reason: parsed.data.reason ?? null });
  } catch (err) {
    if (err instanceof MoneyError) return NextResponse.json({ error: err.message }, { status: err.status });
    return NextResponse.json({ error: "Could not update this user. Please try again." }, { status: 500 });
  }
  return NextResponse.json({ ok: true });
}
