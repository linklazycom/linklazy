import { NextResponse } from "next/server";
import { z } from "zod";
import { requireAdmin } from "@/lib/require-admin";
import { readJson } from "@/lib/links/http";
import { buildPricingRows } from "@/lib/usage/pricing";
import { clearUsagePricingCache } from "@/lib/usage/server";

const schema = z.object({
  enabled: z.boolean(),
  prices: z.record(z.string(), z.number()),
  freePerDay: z.record(z.string(), z.number()),
});

/** Saves the usage price list and the master charging switch (Batch E4a: PostgreSQL, admin re-checked in the write transaction, settings + admin log atomically). */
export async function POST(request: Request) {
  const admin = await requireAdmin();
  if ("error" in admin) return NextResponse.json({ error: admin.error.message }, { status: admin.error.status });

  const parsed = schema.safeParse(await readJson(request, 10_000));
  if (!parsed.success) return NextResponse.json({ error: "Invalid request." }, { status: 400 });
  const built = buildPricingRows(parsed.data);
  if (!built.ok) return NextResponse.json({ error: built.error }, { status: 400 });

  const db = await import("@/lib/db/usage-content");
  try {
    await db.saveUsagePricingPg(admin.adminId, built.rows, {
      enabled: parsed.data.enabled,
      prices: parsed.data.prices,
      freePerDay: parsed.data.freePerDay,
    });
  } catch (err) {
    if (err instanceof db.UsageContentError) return NextResponse.json({ error: err.message }, { status: err.status });
    return NextResponse.json({ error: "Could not save settings." }, { status: 500 });
  }
  clearUsagePricingCache();
  return NextResponse.json({ ok: true });
}
