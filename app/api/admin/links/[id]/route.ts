import { NextResponse } from "next/server";
import { z } from "zod";
import { requireAdmin } from "@/lib/require-admin";
import { adminLinkActionPg, LinkDbError } from "@/lib/links/db";
import { readJson } from "@/lib/links/http";
import { cleanText } from "@/lib/links/fields";
import { notifyLinkOwner } from "@/lib/link-notices";

const schema = z.object({
  action: z.enum(["takedown", "restore"]),
  note: z.string().max(500).nullish(),
  flag_owner: z.boolean().optional(),
});

/** Admin takedown / restore of a single short link. */
export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!z.string().uuid().safeParse(id).success) return NextResponse.json({ error: "Link not found." }, { status: 404 });
  const admin = await requireAdmin();
  if ("error" in admin) return NextResponse.json({ error: admin.error.message }, { status: admin.error.status });
  const { adminId } = admin;

  const parsed = schema.safeParse(await readJson(request, 10_000));
  if (!parsed.success) return NextResponse.json({ error: "Invalid request." }, { status: 400 });
  const { action, flag_owner } = parsed.data;
  const note = cleanText(parsed.data.note, 500);

  // PostgreSQL: admin re-checked, link locked, log in the same transaction.
  let link;
  try {
    link = await adminLinkActionPg({ adminId, id, action, note, flagOwner: !!flag_owner });
  } catch (err) {
    if (err instanceof LinkDbError) return NextResponse.json({ error: err.message }, { status: err.status });
    return NextResponse.json({ error: "Could not update the link." }, { status: 500 });
  }
  // Tell the owner (best effort; the takedown itself never depends on the email).
  const emailSent = await notifyLinkOwner(link.userId, action, { slug: link.slug, note });
  return NextResponse.json({ ok: true, emailSent });
}
