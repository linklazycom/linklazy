import { NextResponse } from "next/server";
import { z } from "zod";
import { requireAdmin } from "@/lib/require-admin";

/**
 * Create a blog article (Batch E4c: PostgreSQL). Admin-only: requireAdmin
 * first, then the role is re-checked against PG profiles inside the write
 * transaction (banned/suspended refused). published_at is set only when
 * the article is created published. Database error text is never returned.
 */
const articleSchema = z.object({
  title: z.string().trim().min(1).max(300),
  slug: z.string().trim().min(1).max(200).regex(/^[a-z0-9-]+$/, "Use lowercase letters, numbers, and hyphens only"),
  meta_description: z.string().trim().max(300).optional(),
  target_keyword: z.string().trim().max(200).optional(),
  category: z.string().trim().min(1).max(80).default("General"),
  content: z.string().trim().min(1).max(500000),
  status: z.enum(["draft", "published", "archived"]).default("draft"),
});

export async function POST(request: Request) {
  const admin = await requireAdmin();
  if ("error" in admin) return NextResponse.json({ error: admin.error.message }, { status: admin.error.status });

  const parsed = articleSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.flatten().fieldErrors }, { status: 400 });
  }

  const db = await import("@/lib/db/articles-tools");
  try {
    await db.createArticlePg(admin.adminId, parsed.data);
  } catch (err) {
    if (err instanceof db.ArticlesError) return NextResponse.json({ error: err.message }, { status: err.status });
    return NextResponse.json({ error: "Could not save this article. The slug may already be used." }, { status: 500 });
  }
  return NextResponse.json({ ok: true });
}
