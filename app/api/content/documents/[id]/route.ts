import { NextResponse } from "next/server";
import { requireProjectUser } from "@/lib/projects/auth";
import { readJson } from "@/lib/links/http";
import { isUuid, validateDocumentPatch } from "@/lib/content/documents";

/** Someone else's (or a missing) document is always a plain 404: its existence is never revealed. Batch E4a: PostgreSQL, every write filtered by the signed-in owner. */
export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const gate = await requireProjectUser();
  if ("error" in gate) return gate.error;
  const { id } = await params;
  if (!isUuid(id)) return NextResponse.json({ error: "Not found." }, { status: 404 });
  const body = await readJson(request, 120_000);
  if (!body || typeof body !== "object") return NextResponse.json({ error: "Invalid request." }, { status: 400 });
  const v = validateDocumentPatch(body as Record<string, unknown>);
  if (!v.ok) return NextResponse.json({ error: v.message, field: v.field }, { status: 400 });

  try {
    const { patchContentDocumentPg } = await import("@/lib/db/usage-content");
    if (!(await patchContentDocumentPg(gate.ctx.userId, id, v.value))) {
      return NextResponse.json({ error: "Not found." }, { status: 404 });
    }
  } catch {
    return NextResponse.json({ error: "Could not save the document." }, { status: 500 });
  }
  return NextResponse.json({ ok: true });
}

export async function DELETE(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const gate = await requireProjectUser();
  if ("error" in gate) return gate.error;
  const { id } = await params;
  if (!isUuid(id)) return NextResponse.json({ error: "Not found." }, { status: 404 });
  try {
    const { deleteContentDocumentPg } = await import("@/lib/db/usage-content");
    if (!(await deleteContentDocumentPg(gate.ctx.userId, id))) {
      return NextResponse.json({ error: "Not found." }, { status: 404 });
    }
  } catch {
    return NextResponse.json({ error: "Could not delete the document." }, { status: 500 });
  }
  return NextResponse.json({ ok: true });
}
