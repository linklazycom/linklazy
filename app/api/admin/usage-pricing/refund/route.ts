import { NextResponse } from "next/server";
import { z } from "zod";
import { requireAdmin } from "@/lib/require-admin";
import { readJson } from "@/lib/links/http";

const schema = z.object({ charge_id: z.string().uuid() });

/** Admin refund of one usage charge (idempotent: pressing it twice returns the money once). Batch E4a: PostgreSQL; admin re-check, exactly-once refund and admin log in one transaction. */
export async function POST(request: Request) {
  const admin = await requireAdmin();
  if ("error" in admin) return NextResponse.json({ error: admin.error.message }, { status: admin.error.status });

  const parsed = schema.safeParse(await readJson(request, 2_000));
  if (!parsed.success) return NextResponse.json({ error: "Invalid request." }, { status: 400 });

  const db = await import("@/lib/db/usage-content");
  try {
    await db.adminRefundUsageChargePg(admin.adminId, parsed.data.charge_id);
  } catch (err) {
    if (err instanceof db.UsageContentError) return NextResponse.json({ error: err.message }, { status: err.status });
    return NextResponse.json({ error: "The refund failed. Nothing was changed; please try again." }, { status: 500 });
  }
  return NextResponse.json({ ok: true });
}
