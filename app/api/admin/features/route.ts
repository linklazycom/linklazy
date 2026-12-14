import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/require-admin";
import { readJson } from "@/lib/links/http";
import { toolById } from "@/lib/features/registry";
import { clearToolFlagCache } from "@/lib/features/gate";

/**
 * Switches one user-facing tool on or off (Batch 16C). Admin only; only
 * keys from the tool list can be written. Batch D: PostgreSQL, switch +
 * admin log in one transaction with the admin re-checked in PG.
 */
export async function POST(request: Request) {
  const auth = await requireAdmin();
  if ("error" in auth) return NextResponse.json({ error: auth.error.message }, { status: auth.error.status });
  const body = (await readJson(request, 2_000)) as { id?: unknown; enabled?: unknown } | null;
  const tool = typeof body?.id === "string" ? toolById(body.id) : undefined;
  if (!tool || typeof body?.enabled !== "boolean") return NextResponse.json({ error: "Invalid request." }, { status: 400 });

  const db = await import("@/lib/db/admin-content");
  try {
    await db.saveFeatureTogglePg(auth.adminId, { toolId: tool.id, flagKey: tool.flagKey, enabled: body.enabled });
  } catch (err) {
    if (err instanceof db.ContentError) return NextResponse.json({ error: err.message }, { status: err.status });
    return NextResponse.json({ error: "Could not save the switch." }, { status: 500 });
  }
  clearToolFlagCache();
  return NextResponse.json({ ok: true });
}
