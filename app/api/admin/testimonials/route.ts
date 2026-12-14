import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/require-admin";
import { readJson } from "@/lib/links/http";
import { validateTestimonial } from "@/lib/growth/testimonials";

/**
 * Adds a testimonial (Batch 18). It can only be published together with
 * the admin's confirmation that the person agreed. Batch D: PostgreSQL,
 * row + admin log in one transaction.
 */
export async function POST(request: Request) {
  const auth = await requireAdmin();
  if ("error" in auth) return NextResponse.json({ error: auth.error.message }, { status: auth.error.status });
  const body = await readJson(request, 10_000);
  if (!body || typeof body !== "object") return NextResponse.json({ error: "Invalid request." }, { status: 400 });
  const v = validateTestimonial(body as Record<string, unknown>);
  if (!v.ok) return NextResponse.json({ error: v.message, field: v.field }, { status: 400 });

  const db = await import("@/lib/db/admin-content");
  try {
    const id = await db.createTestimonialPg(auth.adminId, v.value);
    return NextResponse.json({ ok: true, id });
  } catch (err) {
    if (err instanceof db.ContentError) return NextResponse.json({ error: err.message }, { status: err.status });
    return NextResponse.json({ error: "Could not save." }, { status: 500 });
  }
}
