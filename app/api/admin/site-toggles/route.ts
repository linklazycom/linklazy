import { NextResponse } from "next/server";
import { inArray } from "drizzle-orm";
import { z } from "zod";
import { getGuardUser } from "@/lib/auth/guard";
import { getDb } from "@/lib/db/client";
import { siteSettings } from "@/lib/db/schema";

export const dynamic = "force-dynamic";

/**
 * Batch C (new, thin and purpose-built): the three SiteToggles switches on
 * PG, because a client component cannot read PG and /api/settings is still
 * Supabase until Batch D. Non-banned admin only, fixed key allowlist,
 * "on"|"off" only — not a settings proxy. Missing rows fail safe:
 * maintenance off, signup CLOSED, messaging on.
 */
const KEYS = ["maintenance_mode", "signup_open", "order_chat_enabled"] as const;
const DEFAULTS: Record<string, string> = { maintenance_mode: "off", signup_open: "off", order_chat_enabled: "on" };
const bodySchema = z.object({ key: z.enum(KEYS), value: z.enum(["on", "off"]) });

async function requireAdmin() {
  const { user } = await getGuardUser();
  if (!user) return { error: NextResponse.json({ error: "Not authenticated" }, { status: 401 }) };
  if (user.role !== "admin" || user.isBanned) return { error: NextResponse.json({ error: "Forbidden" }, { status: 403 }) };
  return { user };
}

export async function GET() {
  const auth = await requireAdmin();
  if (auth.error) return auth.error;
  try {
    const rows = await getDb().select({ key: siteSettings.key, value: siteSettings.value })
      .from(siteSettings).where(inArray(siteSettings.key, [...KEYS]));
    const values = { ...DEFAULTS };
    for (const r of rows) if (r.value === "on" || r.value === "off") values[r.key] = r.value;
    return NextResponse.json({ values }, { headers: { "Cache-Control": "no-store" } });
  } catch {
    return NextResponse.json({ error: "Could not load site controls." }, { status: 500 });
  }
}

export async function POST(request: Request) {
  const auth = await requireAdmin();
  if (auth.error) return auth.error;
  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Invalid toggle." }, { status: 400 });
  try {
    await getDb().insert(siteSettings)
      .values({ key: parsed.data.key, value: parsed.data.value, updatedBy: auth.user!.id, updatedAt: new Date() })
      .onConflictDoUpdate({ target: siteSettings.key, set: { value: parsed.data.value, updatedBy: auth.user!.id, updatedAt: new Date() } });
  } catch {
    return NextResponse.json({ error: "Could not save this toggle." }, { status: 500 });
  }
  return NextResponse.json({ ok: true });
}
