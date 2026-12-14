import { NextResponse } from "next/server";
import { requireBacklinkUser } from "@/lib/backlinks/auth";
import { dbOwnBacklinkExport } from "@/lib/backlinks/queries";
import { toCsv } from "@/lib/links/csv";
import { BACKLINK_EXPORT_HEADERS, linkTypeLabel } from "@/lib/backlinks/rules";
import { STATUS_LABEL } from "@/lib/backlinks/labels";
import type { BacklinkStatus } from "@/lib/backlinks/check";

const STATUSES = Object.keys(STATUS_LABEL);

/** CSV of the user's tracked backlinks (Batch E2: PG, scoped by user_id in the query). */
export async function GET(request: Request) {
  const gate = await requireBacklinkUser();
  if ("error" in gate) return gate.error;

  const url = new URL(request.url);
  const project = url.searchParams.get("project") ?? "";
  const status = url.searchParams.get("status") ?? "";

  let data: Awaited<ReturnType<typeof dbOwnBacklinkExport>>;
  try {
    data = await dbOwnBacklinkExport(gate.ctx.userId, { project, status, statuses: STATUSES });
  } catch {
    return NextResponse.json({ error: "Could not export your backlinks." }, { status: 500 });
  }
  const names = new Map(data.projects.map((p) => [p.id, p.name]));

  const csv = toCsv(
    BACKLINK_EXPORT_HEADERS,
    data.rows.map((r) => [
      r.source_url, r.target_url, STATUS_LABEL[r.status as BacklinkStatus] ?? r.status, r.reason ?? "", linkTypeLabel(r.rel, r.is_follow), r.anchor_text ?? "", r.found_anchor ?? "",
      r.project_id ? names.get(r.project_id) ?? "" : "", r.last_checked_at ?? "", r.first_found_at ?? "", r.last_found_at ?? "", r.consecutive_failures,
    ])
  );
  return new NextResponse(csv, {
    headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": 'attachment; filename="linklazy-backlinks.csv"', "Cache-Control": "no-store" },
  });
}
