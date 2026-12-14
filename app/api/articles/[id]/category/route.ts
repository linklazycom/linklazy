import { NextResponse } from "next/server";
import { z } from "zod";
import { requireAdmin } from "@/lib/require-admin";
import { isUuid } from "@/lib/opportunities/rules";

/** Category-only article update (Batch E4c: PostgreSQL, admin re-checked in the write transaction). */
const schema = z.object({
  category: z.string().trim().min(1).max(80),
});

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const admin = await requireAdmin();
  if ("error" in admin) return NextResponse.json({ error: admin.error.message }, { status: admin.error.status });
  if (!isUuid(id)) return NextResponse.json({ error: "Article not found" }, { status: 404 });

  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.flatten().fieldErrors }, { status: 400 });
  }

  const db = await import("@/lib/db/articles-tools");
  try {
    await db.patchArticleCategoryPg(admin.adminId, id, parsed.data.category);
  } catch (err) {
    if (err instanceof db.ArticlesError) return NextResponse.json({ error: err.message }, { status: err.status });
    return NextResponse.json({ error: "Could not save this category." }, { status: 500 });
  }
  return NextResponse.json({ ok: true });
}
