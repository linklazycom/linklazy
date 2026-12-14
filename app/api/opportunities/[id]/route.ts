import { NextResponse } from "next/server";
import { requireProjectUser } from "@/lib/projects/auth";
import { readJson } from "@/lib/links/http";
import { isUuid, validateOppPatch } from "@/lib/opportunities/rules";

/**
 * Changes the status and/or note of one of the user's opportunities.
 * Batch E4b: PG, scoped by user_id in the write itself (no RLS), so
 * another user's id is a 404 and reveals nothing.
 */
export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const gate = await requireProjectUser();
  if ("error" in gate) return gate.error;
  const { id } = await params;
  if (!isUuid(id)) return NextResponse.json({ error: "Not found." }, { status: 404 });
  const body = await readJson(request, 10_000);
  if (!body || typeof body !== "object") return NextResponse.json({ error: "Invalid request." }, { status: 400 });
  const v = validateOppPatch(body as Record<string, unknown>);
  if (!v.ok) return NextResponse.json({ error: v.message, field: v.field }, { status: 400 });

  try {
    const { patchOwnOpportunityPg } = await import("@/lib/opportunities/db");
    if (!(await patchOwnOpportunityPg(gate.ctx.userId, id, v.value))) {
      return NextResponse.json({ error: "Not found." }, { status: 404 });
    }
  } catch {
    return NextResponse.json({ error: "Could not save the change." }, { status: 500 });
  }
  return NextResponse.json({ ok: true });
}

export async function DELETE(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const gate = await requireProjectUser();
  if ("error" in gate) return gate.error;
  const { id } = await params;
  if (!isUuid(id)) return NextResponse.json({ error: "Not found." }, { status: 404 });
  try {
    const { deleteOwnOpportunityPg } = await import("@/lib/opportunities/db");
    if (!(await deleteOwnOpportunityPg(gate.ctx.userId, id))) {
      return NextResponse.json({ error: "Not found." }, { status: 404 });
    }
  } catch {
    return NextResponse.json({ error: "Could not delete." }, { status: 500 });
  }
  return NextResponse.json({ ok: true });
}
