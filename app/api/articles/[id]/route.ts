import { NextResponse } from "next/server";
import { z } from "zod";
import { requireAdmin } from "@/lib/require-admin";
import { isUuid } from "@/lib/opportunities/rules";

/**
 * Update a blog article (Batch E4c: PostgreSQL). Admin-only, role
 * re-checked in PG inside the write transaction; published_at moves only
 * on the transition into published, so editing a live article keeps its
 * original publish time. A missing article is a 404 now — the old route
 * updated zero rows and still said ok.
 */
const articleSchema = z.object({
  title: z.string().trim().min(1).max(300),
  slug: z.string().trim().min(1).max(200).regex(/^[a-z0-9-]+$/, "Use lowercase letters, numbers, and hyphens only"),
  meta_description: z.string().trim().max(300).optional(),
  target_keyword: z.string().trim().max(200).optional(),
  category: z.string().trim().min(1).max(80).default("General"),
  content: z.string().trim().min(1).max(500000),
  status: z.enum(["draft", "published", "archived"]),
});

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const admin = await requireAdmin();
  if ("error" in admin) return NextResponse.json({ error: admin.error.message }, { status: admin.error.status });
  if (!isUuid(id)) return NextResponse.json({ error: "Article not found" }, { status: 404 });

  const parsed = articleSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.flatten().fieldErrors }, { status: 400 });
  }

  const db = await import("@/lib/db/articles-tools");
  try {
    await db.patchArticlePg(admin.adminId, id, parsed.data);
  } catch (err) {
    if (err instanceof db.ArticlesError) return NextResponse.json({ error: err.message }, { status: err.status });
    return NextResponse.json({ error: "Could not save this article. The slug may already be used." }, { status: 500 });
  }
  return NextResponse.json({ ok: true });
}
