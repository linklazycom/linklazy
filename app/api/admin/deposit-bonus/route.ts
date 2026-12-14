import { NextResponse } from "next/server";
import { z } from "zod";
import { requireAdmin } from "@/lib/require-admin";
import { validateBonusInput } from "@/lib/deposit-bonus";

const schema = z.object({
  enabled: z.boolean(),
  minAmount: z.number(),
  percent: z.number(),
  maxBonus: z.number(),
});

/**
 * Saves the deposit-bonus settings (switch, minimum top-up, percent, cap)
 * into site_settings. Batch D: PostgreSQL — all four fixed keys plus the
 * admin log in one transaction, admin re-checked in PG.
 */
export async function POST(request: Request) {
  const admin = await requireAdmin();
  if ("error" in admin) return NextResponse.json({ error: admin.error.message }, { status: admin.error.status });

  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Invalid request." }, { status: 400 });
  const built = validateBonusInput(parsed.data);
  if (!built.ok) return NextResponse.json({ error: built.error }, { status: 400 });

  const db = await import("@/lib/db/admin-content");
  try {
    await db.saveDepositBonusSettingsPg(admin.adminId, built.rows, parsed.data);
  } catch (err) {
    if (err instanceof db.ContentError) return NextResponse.json({ error: err.message }, { status: err.status });
    return NextResponse.json({ error: "Could not save settings." }, { status: 500 });
  }
  return NextResponse.json({ ok: true });
}
