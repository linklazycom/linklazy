import { NextResponse } from "next/server";
import { z } from "zod";
import { requireAdmin } from "@/lib/require-admin";
import { adminReportResolvePg, LinkDbError } from "@/lib/links/db";
import { notifyLinkOwner } from "@/lib/link-notices";
import { readJson } from "@/lib/links/http";
import { cleanText } from "@/lib/links/fields";

const schema = z.object({
  action: z.enum(["takedown", "dismiss"]),
  note: z.string().max(500).nullish(),
  flag_owner: z.boolean().optional(),
});

/** Resolves an abuse report: take the link down (closing all open reports for it) or dismiss. */
export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!z.string().uuid().safeParse(id).success) return NextResponse.json({ error: "Report not found." }, { status: 404 });
  const admin = await requireAdmin();
  if ("error" in admin) return NextResponse.json({ error: admin.error.message }, { status: admin.error.status });
  const { adminId } = admin;

  const parsed = schema.safeParse(await readJson(request, 10_000));
  if (!parsed.success) return NextResponse.json({ error: "Invalid request." }, { status: 400 });
  const note = cleanText(parsed.data.note, 500);

  let notify;
  try {
    notify = await adminReportResolvePg({ adminId, id, action: parsed.data.action, note, flagOwner: !!parsed.data.flag_owner });
  } catch (err) {
    if (err instanceof LinkDbError) return NextResponse.json({ error: err.message }, { status: err.status });
    return NextResponse.json({ error: "Could not handle the report." }, { status: 500 });
  }
  // Best effort, after the takedown has committed.
  if (notify) await notifyLinkOwner(notify.userId, "takedown", { slug: notify.slug, note });
  return NextResponse.json({ ok: true });
}
