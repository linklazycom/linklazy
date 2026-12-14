import { authenticateApi, apiError, apiJson } from "@/lib/api/auth";
import { UUID } from "@/lib/api/links";
import { getOwnedLinkPg, linkAnalyticsPg } from "@/lib/links/db";
import { parseAnalytics } from "@/lib/analytics/format";

export const dynamic = "force-dynamic";

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!UUID.safeParse(id).success) return apiError(404, "not_found", "Link not found.");
  const auth = await authenticateApi(request, "links:read");
  if ("error" in auth) return auth.error;

  const days = Math.max(1, Math.min(365, Number.parseInt(new URL(request.url).searchParams.get("days") ?? "30", 10) || 30));
  // Ownership is proven here and re-checked inside linkAnalyticsPg.
  const link = await getOwnedLinkPg(id, auth.ctx.userId).catch(() => null);
  if (!link) return apiError(404, "not_found", "Link not found.");

  const raw = await linkAnalyticsPg(id, days, { userId: auth.ctx.userId, allowAdmin: false }).catch(() => null);
  const a = parseAnalytics(raw);
  if (!a) return apiError(500, "server_error", "Statistics are not available right now.");
  return apiJson({
    data: {
      days: a.days,
      from: a.from,
      totals: a.totals,
      daily: a.daily,
      countries: a.countries,
      devices: a.devices,
      browsers: a.browsers,
      referrers: a.referrers,
      sources: a.sources,
    },
  });
}
