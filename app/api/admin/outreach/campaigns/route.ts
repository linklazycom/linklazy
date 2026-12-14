import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/require-admin";
import { readJson } from "@/lib/links/http";
import { validateCampaign } from "@/lib/outreach/campaign";
import { createCampaignPg, outreachErrorResponse } from "@/lib/outreach/db-server";

/** Creates a campaign. It always starts PAUSED: nothing is handed to Saleshandy until an admin activates it. */
export async function POST(request: Request) {
  const auth = await requireAdmin();
  if ("error" in auth) return NextResponse.json({ error: auth.error.message }, { status: auth.error.status });
  const body = await readJson(request, 20_000);
  if (!body || typeof body !== "object") return NextResponse.json({ error: "Invalid request." }, { status: 400 });
  const v = validateCampaign(body as Record<string, unknown>);
  if (!v.ok) return NextResponse.json({ error: v.message, field: v.field }, { status: 400 });
  try {
    const { id } = await createCampaignPg(auth.adminId, v.value);
    return NextResponse.json({ id });
  } catch (err) {
    return outreachErrorResponse(err, "Could not create the campaign.");
  }
}
