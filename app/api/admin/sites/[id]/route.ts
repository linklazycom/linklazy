import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/require-admin";
import { siteSubmissionSchema, type SiteSubmissionInput } from "@/lib/validators/site";
import { isUuid } from "@/lib/opportunities/rules";

// Same field set as new-site submission, but every field optional since
// this is a partial edit — only send what changed.
const editSchema = siteSubmissionSchema.partial();

/**
 * Full-detail edit for an already-listed site — niche, language, metrics,
 * price, link terms, guidelines, etc. Approve/reject, DR re-check,
 * featured and owner reassignment have their own routes; verified DR,
 * status, owner and admin notes can never be set here.
 *
 * Batch D: PostgreSQL, admin re-checked in the write transaction, $25
 * paid floor on the merged row at the live PG rate, admin log in the
 * same transaction.
 *
 * Only keys actually present in the body are written: zod .partial()
 * still applies the submission defaults (language "en", accepts_paid
 * true, turnaround 48, pay_per_view_enabled false, ...), so the old
 * route silently reset every omitted defaulted field on each edit —
 * including switching a seller's pay-per-view off.
 */
export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const check = await requireAdmin();
  if ("error" in check) {
    return NextResponse.json({ error: check.error.message }, { status: check.error.status });
  }
  const { id } = await params;
  if (!isUuid(id)) return NextResponse.json({ error: "Site not found" }, { status: 404 });

  const body = await request.json().catch(() => null);
  const parsed = editSchema.safeParse(body);
  if (!parsed.success || !body || typeof body !== "object") {
    return NextResponse.json(
      { error: parsed.success ? "Invalid request" : parsed.error.flatten().fieldErrors },
      { status: 400 }
    );
  }
  const submitted = new Set(Object.keys(body as Record<string, unknown>));
  const fields = Object.fromEntries(
    Object.entries(parsed.data).filter(([k, v]) => submitted.has(k) && v !== undefined)
  ) as Partial<SiteSubmissionInput>;

  if (Object.keys(fields).length === 0) {
    return NextResponse.json({ error: "No fields to update" }, { status: 400 });
  }

  const db = await import("@/lib/db/admin-content");
  try {
    return NextResponse.json({ site: await db.editSitePg(check.adminId, id, fields) });
  } catch (err) {
    if (err instanceof db.ContentError) return NextResponse.json({ error: err.message }, { status: err.status });
    return NextResponse.json({ error: "Could not save these changes. The URL may already be listed." }, { status: 500 });
  }
}
