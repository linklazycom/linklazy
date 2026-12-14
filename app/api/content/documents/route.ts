import { NextResponse } from "next/server";
import { requireProjectUser } from "@/lib/projects/auth";
import { readJson } from "@/lib/links/http";
import { validateNewDocument } from "@/lib/content/documents";

/** Saves a draft the user has edited (Batch E4a: PostgreSQL). Own rows only; the per-user cap and project ownership are checked in the insert transaction. */
export async function POST(request: Request) {
  const gate = await requireProjectUser();
  if ("error" in gate) return gate.error;
  const body = await readJson(request, 120_000);
  if (!body || typeof body !== "object") return NextResponse.json({ error: "Invalid request." }, { status: 400 });
  const v = validateNewDocument(body as Record<string, unknown>);
  if (!v.ok) return NextResponse.json({ error: v.message, field: v.field }, { status: 400 });

  const db = await import("@/lib/db/usage-content");
  try {
    const id = await db.createContentDocumentPg(gate.ctx.userId, v.value);
    return NextResponse.json({ id });
  } catch (err) {
    if (err instanceof db.UsageContentError) return NextResponse.json({ error: err.message, field: err.field }, { status: err.status });
    return NextResponse.json({ error: "Could not save the document." }, { status: 500 });
  }
}
