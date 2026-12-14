import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/require-admin";
import { isUuid } from "@/lib/content/documents";
import { runOutreachPush } from "@/lib/outreach/push";
import { assertOutreachAdmin, logOutreachAdmin, outreachErrorResponse } from "@/lib/outreach/db-server";

export const maxDuration = 60;

/** "Send now": hands the next batch of contacts to Saleshandy for one campaign, within the campaign's daily limit (counted per UTC day). */
export async function POST(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireAdmin();
  if ("error" in auth) return NextResponse.json({ error: auth.error.message }, { status: auth.error.status });
  const { id } = await params;
  if (!isUuid(id)) return NextResponse.json({ error: "Not found." }, { status: 404 });
  try {
    // PG re-check (banned/suspended refused too) before anything is sent.
    await assertOutreachAdmin(auth.adminId);
    const run = await runOutreachPush({ campaignId: id });
    if (!run.ok) return NextResponse.json({ error: run.error }, { status: 400 });
    await logOutreachAdmin(auth.adminId, "outreach_manual_push", "outreach_campaigns", id, { pushed: run.results[0]?.pushed ?? 0 });
    return NextResponse.json({ ok: true, result: run.results[0] ?? null });
  } catch (err) {
    return outreachErrorResponse(err, "Could not run the push.");
  }
}
