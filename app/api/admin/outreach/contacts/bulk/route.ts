import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/require-admin";
import { readJson } from "@/lib/links/http";
import { isHoldReason } from "@/lib/outreach/rules";
import { bulkHeldPg, outreachErrorResponse } from "@/lib/outreach/db-server";

/**
 * Bulk decisions on HELD contacts. Releasing needs the typed word RELEASE: it is the moment the admin takes
 * responsibility for emailing people that the safety hold stopped. The database still refuses anyone on the
 * do-not-email list (they come out as unsubscribed/blocked, not active).
 */
export async function POST(request: Request) {
  const auth = await requireAdmin();
  if ("error" in auth) return NextResponse.json({ error: auth.error.message }, { status: auth.error.status });
  const body = await readJson(request, 5_000);
  if (!body || typeof body !== "object") return NextResponse.json({ error: "Invalid request." }, { status: 400 });
  const b = body as Record<string, unknown>;
  if (!isHoldReason(b.reason)) return NextResponse.json({ error: "Choose which held group to change." }, { status: 400 });

  if (b.action === "release_held" || b.action === "block_held") {
    if (b.action === "release_held" && b.confirm !== "RELEASE") {
      return NextResponse.json({ error: "Type RELEASE to confirm.", field: "confirm" }, { status: 400 });
    }
    try {
      const changed = await bulkHeldPg(auth.adminId, b.action, b.reason);
      return NextResponse.json({ ok: true, changed });
    } catch (err) {
      return outreachErrorResponse(err, b.action === "release_held" ? "Could not release the contacts." : "Could not block the contacts.");
    }
  }

  return NextResponse.json({ error: "Unknown action." }, { status: 400 });
}
