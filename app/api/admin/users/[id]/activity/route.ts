import { NextResponse } from "next/server";
import { z } from "zod";
import { requireAdmin } from "@/lib/require-admin";

/**
 * Everything one user has done on the platform, for the admin
 * user-detail page: listed sites, orders as buyer/seller, disputes
 * they raised, wallet ledger entries, withdrawal requests, and support
 * tickets. Each list is capped at the last 50, newest first — an
 * investigation view, not a paginated export. Support rows carry no
 * access token. Batch D part 3: AdminBolt PostgreSQL only, 503 with
 * no DATABASE_URL; a banned/suspended admin is refused by the PG check.
 */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const check = await requireAdmin();
  if ("error" in check) return NextResponse.json({ error: check.error.message }, { status: check.error.status });
  if (!process.env.DATABASE_URL) {
    return NextResponse.json({ error: "User activity is temporarily unavailable." }, { status: 503 });
  }
  const { id: userId } = await params;
  if (!z.string().uuid().safeParse(userId).success) {
    return NextResponse.json({ error: "User not found" }, { status: 404 });
  }

  const { assertActiveAdminPg, MoneyError } = await import("@/lib/db/admin-money");
  try {
    await assertActiveAdminPg(check.adminId);
    const { getUserActivityPg } = await import("@/lib/db/admin-users");
    const activity = await getUserActivityPg(userId);
    if (!activity) return NextResponse.json({ error: "User not found" }, { status: 404 });
    return NextResponse.json(activity);
  } catch (err) {
    if (err instanceof MoneyError) return NextResponse.json({ error: err.message }, { status: err.status });
    return NextResponse.json({ error: "Could not load user activity." }, { status: 500 });
  }
}
