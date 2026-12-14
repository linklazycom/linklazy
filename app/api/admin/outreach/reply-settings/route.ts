import { NextResponse } from "next/server";
import { z } from "zod";
import { requireAdmin } from "@/lib/require-admin";
import { readJson } from "@/lib/links/http";
import { validateInboxTemplate } from "@/lib/outreach/notify";
import { outreachErrorResponse, saveReplySettingsPg } from "@/lib/outreach/db-server";

const schema = z.object({ notify: z.boolean(), inbox_link_template: z.string().max(1000).nullish() });

/** Saves the reply-alert switch and the Saleshandy conversation link template (Batch 23C). */
export async function POST(request: Request) {
  const auth = await requireAdmin();
  if ("error" in auth) return NextResponse.json({ error: auth.error.message }, { status: auth.error.status });
  const parsed = schema.safeParse(await readJson(request, 5_000));
  if (!parsed.success) return NextResponse.json({ error: "Invalid request." }, { status: 400 });
  const template = validateInboxTemplate(parsed.data.inbox_link_template ?? "");
  if (!template.ok) return NextResponse.json({ error: template.message, field: "inbox_link_template" }, { status: 400 });
  try {
    await saveReplySettingsPg(auth.adminId, parsed.data.notify, template.value);
    return NextResponse.json({ ok: true });
  } catch (err) {
    return outreachErrorResponse(err, "Could not save.");
  }
}
