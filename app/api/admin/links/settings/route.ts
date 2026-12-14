import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/require-admin";
import { readJson } from "@/lib/links/http";
import { LINK_LIMIT_DEFS } from "@/lib/links/limits";
import { clearLinkConfigCache } from "@/lib/links/server";
import { adminLinkSettingsPg, LinkDbError } from "@/lib/links/db";

/** Saves the admin-configurable link limits into site_settings (one row per key). */
export async function POST(request: Request) {
  const admin = await requireAdmin();
  if ("error" in admin) return NextResponse.json({ error: admin.error.message }, { status: admin.error.status });
  const { adminId } = admin;

  const body = (await readJson(request, 10_000)) as { values?: Record<string, unknown> } | null;
  const values = body?.values;
  if (!values || typeof values !== "object") return NextResponse.json({ error: "Invalid request." }, { status: 400 });

  const rows: { key: string; value: number }[] = [];
  for (const def of LINK_LIMIT_DEFS) {
    if (!(def.key in values)) continue;
    const n = Number(values[def.key]);
    if (!Number.isInteger(n) || n < def.min || n > def.max) {
      return NextResponse.json({ error: `"${def.label}" must be a whole number between ${def.min} and ${def.max}.` }, { status: 400 });
    }
    rows.push({ key: def.key, value: n });
  }
  if (rows.length === 0) return NextResponse.json({ error: "Nothing to save." }, { status: 400 });

  try {
    await adminLinkSettingsPg(adminId, rows);
  } catch (err) {
    if (err instanceof LinkDbError) return NextResponse.json({ error: err.message }, { status: err.status });
    return NextResponse.json({ error: "Could not save settings." }, { status: 500 });
  }
  clearLinkConfigCache();
  return NextResponse.json({ ok: true });
}
