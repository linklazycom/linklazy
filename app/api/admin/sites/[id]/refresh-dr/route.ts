import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/require-admin";
import { fetchDomainRating } from "@/lib/ahrefs";
import { isUuid } from "@/lib/opportunities/rules";

/**
 * Manual DR re-check for a single site, used by the admin site detail page
 * (e.g. after a dispute over inflated metrics, or right after approval
 * instead of waiting for the weekly cron).
 *
 * Batch D: PostgreSQL. The domain comes from the DB row, never the
 * caller; the provider key stays in lib/ahrefs.ts and its error text is
 * not echoed — a failed check is one sanitized 502. Only a 0-100
 * integer is ever stored as verified DR.
 */
export async function POST(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireAdmin();
  if ("error" in auth) {
    return NextResponse.json({ error: auth.error.message }, { status: auth.error.status });
  }
  const { id } = await params;
  if (!isUuid(id)) return NextResponse.json({ error: "Site not found" }, { status: 404 });

  const db = await import("@/lib/db/admin-content");
  let domain: string | null;
  try {
    domain = await db.getSiteDomainPg(auth.adminId, id);
  } catch (err) {
    if (err instanceof db.ContentError) return NextResponse.json({ error: err.message }, { status: err.status });
    return NextResponse.json({ error: "Could not load this site." }, { status: 500 });
  }
  if (!domain) return NextResponse.json({ error: "Site not found" }, { status: 404 });

  const result = await fetchDomainRating(domain);
  const dr =
    result.ok && result.domainRating != null && Number.isInteger(result.domainRating) &&
    result.domainRating >= 0 && result.domainRating <= 100
      ? result.domainRating
      : null;

  try {
    await db.setSiteDrPg(auth.adminId, id, dr);
  } catch (err) {
    if (err instanceof db.ContentError) return NextResponse.json({ error: err.message }, { status: err.status });
    return NextResponse.json({ error: "Could not save the DR check." }, { status: 500 });
  }
  if (dr === null) return NextResponse.json({ error: "DR check failed" }, { status: 502 });
  return NextResponse.json({ dr_verified: dr });
}
