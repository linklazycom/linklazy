import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/require-admin";
import { readJson } from "@/lib/links/http";
import { validateTicketPatch } from "@/lib/outreach/reply";
import { isOutreachUuid, outreachErrorResponse, patchTicketPg } from "@/lib/outreach/db-server";

/** Changes a ticket's status and/or adds a private note (Batch 16B-3). Admin only. */
export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireAdmin();
  if ("error" in auth) return NextResponse.json({ error: auth.error.message }, { status: auth.error.status });
  const { id } = await params;
  if (!isOutreachUuid(id)) return NextResponse.json({ error: "Not found." }, { status: 404 });
  const body = await readJson(request, 20_000);
  if (!body || typeof body !== "object") return NextResponse.json({ error: "Invalid request." }, { status: 400 });

  const v = validateTicketPatch(body as Record<string, unknown>);
  if (!v.ok) return NextResponse.json({ error: v.message, field: v.field }, { status: 400 });
  try {
    await patchTicketPg(auth.adminId, id, v.value);
    return NextResponse.json({ ok: true });
  } catch (err) {
    return outreachErrorResponse(err, "Could not save the change.");
  }
}
