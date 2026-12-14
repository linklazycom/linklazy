import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/require-admin";
import { readJson } from "@/lib/links/http";
import { isUuid } from "@/lib/opportunities/rules";

/**
 * Edits, publishes/unpublishes or deletes one testimonial. Publishing
 * always re-checks the permission confirmation. Batch D: PostgreSQL —
 * a partial change is merged onto the locked saved row, validated as a
 * whole and logged, all in one transaction.
 */
export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireAdmin();
  if ("error" in auth) return NextResponse.json({ error: auth.error.message }, { status: auth.error.status });
  const { id } = await params;
  if (!isUuid(id)) return NextResponse.json({ error: "Not found." }, { status: 404 });
  const body = await readJson(request, 10_000);
  if (!body || typeof body !== "object") return NextResponse.json({ error: "Invalid request." }, { status: 400 });

  const db = await import("@/lib/db/admin-content");
  try {
    const v = await db.patchTestimonialPg(auth.adminId, id, body as Record<string, unknown>);
    if (!v.ok) return NextResponse.json({ error: v.message, field: v.field }, { status: 400 });
  } catch (err) {
    if (err instanceof db.ContentError) return NextResponse.json({ error: err.message }, { status: err.status });
    return NextResponse.json({ error: "Could not save the change." }, { status: 500 });
  }
  return NextResponse.json({ ok: true });
}

export async function DELETE(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireAdmin();
  if ("error" in auth) return NextResponse.json({ error: auth.error.message }, { status: auth.error.status });
  const { id } = await params;
  if (!isUuid(id)) return NextResponse.json({ error: "Not found." }, { status: 404 });

  const db = await import("@/lib/db/admin-content");
  try {
    await db.deleteTestimonialPg(auth.adminId, id);
  } catch (err) {
    if (err instanceof db.ContentError) return NextResponse.json({ error: err.message }, { status: err.status });
    return NextResponse.json({ error: "Could not delete." }, { status: 500 });
  }
  return NextResponse.json({ ok: true });
}
