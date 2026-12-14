import { NextResponse } from "next/server";
import { requireProjectUser } from "@/lib/projects/auth";
import { toCsv } from "@/lib/links/csv";
import { CONFIDENCE_LABELS, OPP_EXPORT_HEADERS, OPP_STATUS_LABELS, oppTypeLabel, parseOppFilters, type Confidence, type OppStatus } from "@/lib/opportunities/rules";

/** CSV of the user's opportunities with the same filters as the page. Batch E4b: PG, scoped by user_id (no RLS), capped at 5,000 rows. */
export async function GET(request: Request) {
  const gate = await requireProjectUser();
  if ("error" in gate) return gate.error;

  const sp: Record<string, string> = {};
  new URL(request.url).searchParams.forEach((v, k) => {
    sp[k] = v;
  });
  const f = parseOppFilters(sp);

  let rows, projects;
  try {
    const { dbOpportunitiesExport } = await import("@/lib/opportunities/db");
    ({ rows, projects } = await dbOpportunitiesExport(gate.ctx.userId, f));
  } catch {
    return NextResponse.json({ error: "Could not export your opportunities." }, { status: 500 });
  }
  const names = new Map(projects.map((p) => [p.id, p.name]));

  const csv = toCsv(
    OPP_EXPORT_HEADERS,
    rows.map((r) => [
      names.get(r.project_id) ?? "",
      oppTypeLabel(r.opp_type),
      r.score,
      CONFIDENCE_LABELS[r.confidence as Confidence] ?? r.confidence,
      OPP_STATUS_LABELS[r.status as OppStatus] ?? r.status,
      r.domain,
      r.url,
      r.title,
      r.note ?? "",
      String(r.found_at ?? "").slice(0, 10),
    ])
  );
  return new NextResponse(csv, {
    headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": 'attachment; filename="opportunities.csv"', "cache-control": "no-store" },
  });
}
