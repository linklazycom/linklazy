import { NextResponse } from "next/server";
import { z } from "zod";
import { requireAdmin } from "@/lib/require-admin";

const schema = z.object({
  flagged: z.boolean(),
  reason: z.string().trim().max(500).nullish(),
});

/**
 * Flag / unflag for review (Batch D part 3: AdminBolt PostgreSQL
 * only, 503 with no DATABASE_URL). The acting admin is re-checked
 * (role, not banned/suspended) and the target locked inside the
 * transaction that sets the flag and writes admin_logs. Flagging
 * yourself stays allowed: it changes no privilege.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const admin = await requireAdmin();
  if ("error" in admin) return NextResponse.json({ error: admin.error.message }, { status: admin.error.status });
  if (!process.env.DATABASE_URL) {
    return NextResponse.json({ error: "This action is temporarily unavailable." }, { status: 503 });
  }
  const { id: targetId } = await params;
  if (!z.string().uuid().safeParse(targetId).success) {
    return NextResponse.json({ error: "User not found" }, { status: 404 });
  }
  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.flatten().fieldErrors }, { status: 400 });
  }

  const { MoneyError } = await import("@/lib/db/admin-money");
  try {
    const { setUserFlaggedPg } = await import("@/lib/db/admin-users");
    await setUserFlaggedPg({ adminId: admin.adminId, targetId, flagged: parsed.data.flagged, reason: parsed.data.reason ?? null });
  } catch (err) {
    if (err instanceof MoneyError) return NextResponse.json({ error: err.message }, { status: err.status });
    return NextResponse.json({ error: "Could not update this user. Please try again." }, { status: 500 });
  }
  return NextResponse.json({ ok: true });
}
