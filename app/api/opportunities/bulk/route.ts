import { NextResponse } from "next/server";
import { requireProjectUser } from "@/lib/projects/auth";
import { readJson } from "@/lib/links/http";
import { validateOppBulk } from "@/lib/opportunities/rules";

/**
 * Sets the same status on several of the user's own opportunities at once
 * (Batch 23C). Batch E4b: PG, user_id in the write, so others' ids are
 * silently left alone. Bounded by validateOppBulk.
 */
export async function POST(request: Request) {
  const gate = await requireProjectUser();
  if ("error" in gate) return gate.error;
  const body = await readJson(request, 20_000);
  if (!body || typeof body !== "object") return NextResponse.json({ error: "Invalid request." }, { status: 400 });
  const v = validateOppBulk(body as Record<string, unknown>);
  if (!v.ok) return NextResponse.json({ error: v.message }, { status: 400 });

  try {
    const { bulkOwnOpportunitiesPg } = await import("@/lib/opportunities/db");
    const updated = await bulkOwnOpportunitiesPg(gate.ctx.userId, v.ids, v.status);
    return NextResponse.json({ ok: true, updated });
  } catch {
    return NextResponse.json({ error: "Could not save the change." }, { status: 500 });
  }
}
