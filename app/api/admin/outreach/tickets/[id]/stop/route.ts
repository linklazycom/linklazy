import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/require-admin";
import { isOutreachUuid, outreachErrorResponse, stopTicketPg } from "@/lib/outreach/db-server";

/**
 * One click "do not email this person again" for someone who asked to stop (Batch 16B-3).
 * Puts the address on the do-not-email list (the database then moves the contact out of active) and closes the ticket.
 */
export async function POST(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireAdmin();
  if ("error" in auth) return NextResponse.json({ error: auth.error.message }, { status: auth.error.status });
  const { id } = await params;
  if (!isOutreachUuid(id)) return NextResponse.json({ error: "Not found." }, { status: 404 });
  try {
    await stopTicketPg(auth.adminId, id);
    return NextResponse.json({ ok: true });
  } catch (err) {
    return outreachErrorResponse(err, "Could not add the address to the do-not-email list.");
  }
}
