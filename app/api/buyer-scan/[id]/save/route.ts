import { NextResponse } from "next/server";
import { z } from "zod";
import { getGuardUser } from "@/lib/auth/guard";

const bodySchema = z.object({ save: z.boolean() });

/**
 * Pins/unpins a scan on the buyer's history page. Saved scans are exempt
 * from the automatic "keep latest 10 unsaved" pruning that runs on every
 * new scan (see /api/buyer-scan), so buyers can hold onto a scan they
 * want to come back to even after running many more scans later.
 *
 * Capped at 10 saved scans per buyer. Batch E4b: PG — ownership is in
 * every query (no RLS) and the cap check plus update run under a
 * per-buyer lock in lib/buyer-scan-db.ts, so the cap cannot be raced and
 * another buyer's scan id is a plain 404.
 */
export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { user } = await getGuardUser();
  if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
  if (user.isBanned || user.isSuspended) {
    return NextResponse.json({ error: "Your account cannot use this feature." }, { status: 403 });
  }

  const { id } = await params;
  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "Send { save: boolean }" }, { status: 400 });
  }

  try {
    const { setScanSavedPg, MAX_SAVED_SCANS } = await import("@/lib/buyer-scan-db");
    const result = await setScanSavedPg(user.id, id, parsed.data.save);
    if (result === "not_found") return NextResponse.json({ error: "Scan not found" }, { status: 404 });
    if (result === "cap") {
      return NextResponse.json(
        { error: `You can save up to ${MAX_SAVED_SCANS} scans — unsave one first.` },
        { status: 400 }
      );
    }
  } catch {
    return NextResponse.json({ error: "Could not update the scan." }, { status: 500 });
  }

  return NextResponse.json({ id, is_saved: parsed.data.save });
}
