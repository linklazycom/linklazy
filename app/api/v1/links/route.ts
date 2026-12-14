import { authenticateApi, apiError, apiJson } from "@/lib/api/auth";
import { createLinkSchema, parsePaging, publicLink } from "@/lib/api/links";
import { createShortLink } from "@/lib/links/service";
import { listUserLinksApiPg } from "@/lib/links/db";
import { readJson } from "@/lib/links/http";
import { safeSearchTerm } from "@/lib/links/fields";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const auth = await authenticateApi(request, "links:read");
  if ("error" in auth) return auth.error;

  const params = new URL(request.url).searchParams;
  const { page, perPage } = parsePaging(params);
  const q = safeSearchTerm(params.get("q") ?? undefined);
  const folder = (params.get("folder") ?? "").slice(0, 100);
  const tag = (params.get("tag") ?? "").toLowerCase().replace(/[^a-z0-9_-]/g, "").slice(0, 30);

  const result = await listUserLinksApiPg(auth.ctx.userId, { q, folder, tag, page, perPage }).catch(() => null);
  if (!result) return apiError(500, "server_error", "Could not load links.");
  return apiJson({ data: result.rows.map((r) => publicLink(r)), page, per_page: perPage, total: result.total });
}

export async function POST(request: Request) {
  const auth = await authenticateApi(request, "links:write");
  if ("error" in auth) return auth.error;

  const parsed = createLinkSchema.safeParse(await readJson(request));
  if (!parsed.success) return apiError(400, "invalid_request", "Invalid request body. 'destination_url' is required and unknown fields are not allowed.");

  const res = await createShortLink({ userId: auth.ctx.userId, isAdmin: auth.ctx.isAdmin, createdAt: auth.ctx.createdAt }, parsed.data);
  if (!res.ok) return apiError(res.status, res.status === 429 ? "rate_limited" : res.status === 409 ? "conflict" : res.status === 403 ? "limit_reached" : "invalid_request", res.error);
  return apiJson({ data: publicLink(res.data) }, 201);
}
