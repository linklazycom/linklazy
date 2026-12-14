import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/require-admin";

/**
 * Lightweight account search for the admin "assign to" picker — matches
 * by name or email over PG profiles + better-auth emails, capped at 20
 * (Batch D part 3: PostgreSQL only, 503 with no DATABASE_URL; a banned or
 * suspended admin is refused by the PG check).
 */
export async function GET(request: Request) {
  const check = await requireAdmin();
  if ("error" in check) return NextResponse.json({ error: check.error.message }, { status: check.error.status });
  if (!process.env.DATABASE_URL) {
    return NextResponse.json({ error: "User search is temporarily unavailable." }, { status: 503 });
  }
  const { searchParams } = new URL(request.url);
  const q = (searchParams.get("q")?.trim().toLowerCase() ?? "").slice(0, 200);

  const { assertActiveAdminPg, MoneyError } = await import("@/lib/db/admin-money");
  try {
    await assertActiveAdminPg(check.adminId);
    const { searchUsersPg } = await import("@/lib/db/admin-users");
    const merged = await searchUsersPg();
    const filtered = q
      ? merged.filter(
          (u) => u.full_name?.toLowerCase().includes(q) || u.email?.toLowerCase().includes(q)
        )
      : merged;
    return NextResponse.json({ users: filtered.slice(0, 20) });
  } catch (err) {
    if (err instanceof MoneyError) return NextResponse.json({ error: err.message }, { status: err.status });
    return NextResponse.json({ error: "Could not search users." }, { status: 500 });
  }
}
