import { NextResponse } from "next/server";
import { z } from "zod";
import { requireAdmin } from "@/lib/require-admin";
import { isUuid } from "@/lib/opportunities/rules";

/** Batch D: PostgreSQL, admin re-checked in the write transaction. */
const updateSchema = z.object({
  slug: z.string().trim().min(1).max(200).regex(/^[a-z0-9-]+$/).optional(),
  title: z.string().trim().min(1).max(200).optional(),
  summary: z.string().trim().min(1).max(500).optional(),
  content: z.string().trim().min(1).max(100000).optional(),
  metric_before: z.string().trim().max(100).optional(),
  metric_after: z.string().trim().max(100).optional(),
  published: z.boolean().optional(),
});

export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const admin = await requireAdmin();
  if ("error" in admin) return NextResponse.json({ error: admin.error.message }, { status: admin.error.status });
  if (!isUuid(id)) return NextResponse.json({ error: "Case study not found" }, { status: 404 });
  const parsed = updateSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.flatten().fieldErrors }, { status: 400 });
  }
  const db = await import("@/lib/db/admin-content");
  try {
    await db.patchCaseStudyPg(admin.adminId, id, parsed.data);
  } catch (err) {
    if (err instanceof db.ContentError) return NextResponse.json({ error: err.message }, { status: err.status });
    return NextResponse.json({ error: "Could not save this case study. The slug may already be used." }, { status: 500 });
  }
  return NextResponse.json({ ok: true });
}

export async function DELETE(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const admin = await requireAdmin();
  if ("error" in admin) return NextResponse.json({ error: admin.error.message }, { status: admin.error.status });
  if (!isUuid(id)) return NextResponse.json({ error: "Case study not found" }, { status: 404 });
  const db = await import("@/lib/db/admin-content");
  try {
    await db.deleteCaseStudyPg(admin.adminId, id);
  } catch (err) {
    if (err instanceof db.ContentError) return NextResponse.json({ error: err.message }, { status: err.status });
    return NextResponse.json({ error: "Could not delete this case study." }, { status: 500 });
  }
  return NextResponse.json({ ok: true });
}
