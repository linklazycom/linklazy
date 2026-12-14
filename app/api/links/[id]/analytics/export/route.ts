import { NextResponse } from "next/server";
import { z } from "zod";
import { requireLinkUser } from "@/lib/links/auth";
import { parseAnalytics } from "@/lib/analytics/format";
import { analyticsToCsv } from "@/lib/analytics/csv";
import { linkAnalyticsPg } from "@/lib/links/db";

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!z.string().uuid().safeParse(id).success) return NextResponse.json({ error: "Link not found." }, { status: 404 });
  const gate = await requireLinkUser();
  if ("error" in gate) return gate.error;

  const days = [7, 30, 90, 365].includes(Number(new URL(request.url).searchParams.get("days"))) ? Number(new URL(request.url).searchParams.get("days")) : 30;
  // Null unless the caller owns the link (or is an active admin).
  const data = await linkAnalyticsPg(id, days, { userId: gate.ctx.userId, allowAdmin: true }).catch(() => null);
  const analytics = parseAnalytics(data);
  if (!analytics) return NextResponse.json({ error: "Link not found." }, { status: 404 });

  return new NextResponse(analyticsToCsv(analytics), {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="linklazy-analytics-${days}d.csv"`,
      "Cache-Control": "private, no-store",
    },
  });
}
