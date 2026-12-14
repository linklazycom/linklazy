import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/require-admin";

const PAGE_SIZE = 25;

/**
 * Full site directory for admins — every status, with pagination + search
 * + status filter: ?page=1&status=approved&q=domain-or-niche
 *
 * Batch D: PostgreSQL, admin re-checked in PG (banned/suspended
 * refused). Status is an allowlist, the search text is a bound parameter
 * with LIKE wildcards escaped (the old route interpolated it into a
 * PostgREST or() filter), and page/search are bounded.
 */
export async function GET(request: Request) {
  const check = await requireAdmin();
  if ("error" in check) {
    return NextResponse.json({ error: check.error.message }, { status: check.error.status });
  }

  const { searchParams } = new URL(request.url);
  const pageRaw = Math.floor(Number(searchParams.get("page") ?? "1") || 1);
  const page = Math.min(100000, Math.max(1, pageRaw));
  const status = searchParams.get("status") ?? "all";
  const q = (searchParams.get("q")?.trim() ?? "").slice(0, 200);

  const db = await import("@/lib/db/admin-content");
  try {
    const { sites, total } = await db.listAdminSitesPg(check.adminId, {
      page,
      pageSize: PAGE_SIZE,
      status,
      q,
    });
    return NextResponse.json({
      sites,
      page,
      pageSize: PAGE_SIZE,
      total,
      totalPages: Math.max(1, Math.ceil(total / PAGE_SIZE)),
    });
  } catch (err) {
    if (err instanceof db.ContentError) return NextResponse.json({ error: err.message }, { status: err.status });
    return NextResponse.json({ error: "Could not load sites." }, { status: 500 });
  }
}
