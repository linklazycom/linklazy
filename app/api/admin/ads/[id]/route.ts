import { NextResponse } from "next/server";
import { z } from "zod";
import { requireAdmin } from "@/lib/require-admin";
import { isUuid } from "@/lib/opportunities/rules";

/** Batch D: PostgreSQL; see app/api/admin/ads/route.ts for the rules. */
const httpUrl = z
  .string()
  .url()
  .max(2048)
  .refine((v) => /^https?:\/\//i.test(v), "URL must start with http:// or https://");

const patchSchema = z.object({
  placement: z
    .enum(["browse_top", "browse_sidebar", "site_detail_bottom", "dashboard_sidebar", "homepage_below_hero"])
    .optional(),
  kind: z.enum(["image_link", "html"]).optional(),
  image_url: httpUrl.optional().nullable(),
  link_url: httpUrl.optional().nullable(),
  html_code: z.string().trim().max(20000).optional().nullable(),
  alt_text: z.string().trim().max(200).optional().nullable(),
  active: z.boolean().optional(),
  sort_order: z.number().int().min(-1000).max(100000).optional(),
});

export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const check = await requireAdmin();
  if ("error" in check) {
    return NextResponse.json({ error: check.error.message }, { status: check.error.status });
  }
  if (!isUuid(id)) return NextResponse.json({ error: "Ad slot not found" }, { status: 404 });
  const parsed = patchSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.flatten().fieldErrors }, { status: 400 });
  }
  const db = await import("@/lib/db/admin-content");
  try {
    await db.patchAdPg(check.adminId, id, parsed.data);
  } catch (err) {
    if (err instanceof db.ContentError) return NextResponse.json({ error: err.message }, { status: err.status });
    return NextResponse.json({ error: "Could not save this ad slot." }, { status: 500 });
  }
  return NextResponse.json({ ok: true });
}

export async function DELETE(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const check = await requireAdmin();
  if ("error" in check) {
    return NextResponse.json({ error: check.error.message }, { status: check.error.status });
  }
  if (!isUuid(id)) return NextResponse.json({ error: "Ad slot not found" }, { status: 404 });
  const db = await import("@/lib/db/admin-content");
  try {
    await db.deleteAdPg(check.adminId, id);
  } catch (err) {
    if (err instanceof db.ContentError) return NextResponse.json({ error: err.message }, { status: err.status });
    return NextResponse.json({ error: "Could not delete this ad slot." }, { status: 500 });
  }
  return NextResponse.json({ ok: true });
}
