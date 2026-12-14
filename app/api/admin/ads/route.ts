import { NextResponse } from "next/server";
import { z } from "zod";
import { requireAdmin } from "@/lib/require-admin";

/**
 * Batch D: AdminBolt PostgreSQL (lazy-imported lib/db/admin-content.ts,
 * which re-checks the admin in PG — banned/suspended refused).
 * Placements are the fixed set the UI renders; image/link URLs must be
 * http(s). HTML creatives stay admin-only raw HTML exactly as before —
 * no wider than the old route; the missing CSP is Batch G.
 */
const httpUrl = z
  .string()
  .url()
  .max(2048)
  .refine((v) => /^https?:\/\//i.test(v), "URL must start with http:// or https://");

const adSlotSchema = z
  .object({
    placement: z.enum([
      "browse_top",
      "browse_sidebar",
      "site_detail_bottom",
      "dashboard_sidebar",
      "homepage_below_hero",
    ]),
    kind: z.enum(["image_link", "html"]),
    image_url: httpUrl.optional(),
    link_url: httpUrl.optional(),
    html_code: z.string().trim().max(20000).optional(),
    alt_text: z.string().trim().max(200).optional(),
    active: z.boolean().default(true),
    sort_order: z.number().int().min(-1000).max(100000).default(0),
  })
  .refine(
    (v) => (v.kind === "image_link" ? !!v.image_url : !!v.html_code),
    { message: "image_link needs image_url; html needs html_code" }
  );

export async function GET() {
  const check = await requireAdmin();
  if ("error" in check) {
    return NextResponse.json({ error: check.error.message }, { status: check.error.status });
  }
  const db = await import("@/lib/db/admin-content");
  try {
    return NextResponse.json({ slots: await db.listAdsPg(check.adminId) });
  } catch (err) {
    if (err instanceof db.ContentError) return NextResponse.json({ error: err.message }, { status: err.status });
    return NextResponse.json({ error: "Could not load ad slots." }, { status: 500 });
  }
}

export async function POST(request: Request) {
  const check = await requireAdmin();
  if ("error" in check) {
    return NextResponse.json({ error: check.error.message }, { status: check.error.status });
  }
  const parsed = adSlotSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.flatten().fieldErrors }, { status: 400 });
  }
  const db = await import("@/lib/db/admin-content");
  try {
    await db.createAdPg(check.adminId, parsed.data);
  } catch (err) {
    if (err instanceof db.ContentError) return NextResponse.json({ error: err.message }, { status: err.status });
    return NextResponse.json({ error: "Could not save this ad slot." }, { status: 500 });
  }
  return NextResponse.json({ ok: true });
}
