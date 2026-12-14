import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/require-admin";
import { readJson } from "@/lib/links/http";
import { validateSenderIdentity } from "@/lib/outreach/sender";
import { outreachErrorResponse, saveSenderSettingsPg } from "@/lib/outreach/db-server";

export async function POST(request: Request) {
  const auth = await requireAdmin();
  if ("error" in auth) return NextResponse.json({ error: auth.error.message }, { status: auth.error.status });
  const body = await readJson(request, 5_000);
  if (!body || typeof body !== "object") return NextResponse.json({ error: "Invalid request." }, { status: 400 });
  const v = validateSenderIdentity(body as Record<string, unknown>);
  if (!v.ok) return NextResponse.json({ error: v.message, field: v.field }, { status: 400 });
  try {
    await saveSenderSettingsPg(auth.adminId, v.value);
    return NextResponse.json({ ok: true });
  } catch (err) {
    return outreachErrorResponse(err, "Could not save.");
  }
}
