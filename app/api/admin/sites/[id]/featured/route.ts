import { NextResponse } from "next/server";
import { z } from "zod";
import { requireAdmin } from "@/lib/require-admin";
import { isUuid } from "@/lib/opportunities/rules";

const schema = z.object({ is_featured: z.boolean() });

/** Batch D: PostgreSQL; toggle + admin log in one transaction. */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const check = await requireAdmin();
  if ("error" in check) return NextResponse.json({ error: check.error.message }, { status: check.error.status });
  const { id } = await params;
  if (!isUuid(id)) return NextResponse.json({ error: "Site not found" }, { status: 404 });

  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Invalid request" }, { status: 400 });

  const db = await import("@/lib/db/admin-content");
  try {
    await db.setSiteFeaturedPg(check.adminId, id, parsed.data.is_featured);
  } catch (err) {
    if (err instanceof db.ContentError) return NextResponse.json({ error: err.message }, { status: err.status });
    return NextResponse.json({ error: "Could not save this change." }, { status: 500 });
  }
  return NextResponse.json({ ok: true });
}
