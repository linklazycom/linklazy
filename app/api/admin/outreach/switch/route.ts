import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/require-admin";
import { readJson } from "@/lib/links/http";
import { setPushEnabled } from "@/lib/outreach/server";
import { outreachErrorResponse } from "@/lib/outreach/db-server";

/** The master switch for handing contacts to Saleshandy. OFF until an admin turns it on; turning it off stops the cron and manual pushes at once. */
export async function POST(request: Request) {
  const auth = await requireAdmin();
  if ("error" in auth) return NextResponse.json({ error: auth.error.message }, { status: auth.error.status });
  const body = await readJson(request, 1_000);
  const enabled = (body as { enabled?: unknown } | null)?.enabled;
  if (typeof enabled !== "boolean") return NextResponse.json({ error: "Invalid request." }, { status: 400 });
  try {
    await setPushEnabled(enabled, auth.adminId);
    return NextResponse.json({ ok: true, enabled });
  } catch (err) {
    return outreachErrorResponse(err, "Could not save.");
  }
}
