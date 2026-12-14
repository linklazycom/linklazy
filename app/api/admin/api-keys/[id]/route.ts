import { NextResponse } from "next/server";
import { z } from "zod";
import { requireAdmin } from "@/lib/require-admin";
import { adminApiKeyRevokePg, LinkDbError } from "@/lib/links/db";
import { readJson } from "@/lib/links/http";
import { cleanText } from "@/lib/links/fields";
import { notifyApiKeyOwner } from "@/lib/api/admin-notice";

const schema = z.object({ action: z.literal("revoke"), note: z.string().max(500).nullish() });

/** Admin revoke of one API key (Batch 23B). A revoked key stops working at once and cannot be switched back on; the owner makes a new one. */
export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!z.string().uuid().safeParse(id).success) return NextResponse.json({ error: "Key not found." }, { status: 404 });
  const admin = await requireAdmin();
  if ("error" in admin) return NextResponse.json({ error: admin.error.message }, { status: admin.error.status });
  const { adminId } = admin;

  const parsed = schema.safeParse(await readJson(request, 10_000));
  if (!parsed.success) return NextResponse.json({ error: "Invalid request." }, { status: 400 });
  const note = cleanText(parsed.data.note, 500);

  let key;
  try {
    key = await adminApiKeyRevokePg({ adminId, id, note });
  } catch (err) {
    if (err instanceof LinkDbError) return NextResponse.json({ error: err.message }, { status: err.status });
    return NextResponse.json({ error: "Could not revoke the key." }, { status: 500 });
  }
  const emailSent = await notifyApiKeyOwner(null, key.userId, { name: key.name, prefix: key.prefix, note });
  return NextResponse.json({ ok: true, emailSent });
}
