import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/require-admin";
import { readJson } from "@/lib/links/http";
import { validateCampaignPatch } from "@/lib/outreach/campaign";
import { isUuid } from "@/lib/content/documents";
import { deleteCampaignPg, outreachErrorResponse, patchCampaignPg } from "@/lib/outreach/db-server";

export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireAdmin();
  if ("error" in auth) return NextResponse.json({ error: auth.error.message }, { status: auth.error.status });
  const { id } = await params;
  if (!isUuid(id)) return NextResponse.json({ error: "Not found." }, { status: 404 });
  const body = await readJson(request, 5_000);
  if (!body || typeof body !== "object") return NextResponse.json({ error: "Invalid request." }, { status: 400 });
  const v = validateCampaignPatch(body as Record<string, unknown>);
  if (!v.ok) return NextResponse.json({ error: v.message, field: v.field }, { status: 400 });
  try {
    await patchCampaignPg(auth.adminId, id, v.value);
    return NextResponse.json({ ok: true });
  } catch (err) {
    return outreachErrorResponse(err, "Could not save the change.");
  }
}

/** A campaign that already handed contacts to Saleshandy cannot be deleted (the history is kept): pause it instead. */
export async function DELETE(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireAdmin();
  if ("error" in auth) return NextResponse.json({ error: auth.error.message }, { status: auth.error.status });
  const { id } = await params;
  if (!isUuid(id)) return NextResponse.json({ error: "Not found." }, { status: 404 });
  try {
    await deleteCampaignPg(auth.adminId, id);
    return NextResponse.json({ ok: true });
  } catch (err) {
    return outreachErrorResponse(err, "Could not delete the campaign.");
  }
}
