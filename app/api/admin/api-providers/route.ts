import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/require-admin";
import { readJson } from "@/lib/links/http";
import { encryptProviderKey, isEncryptionConfigured, listProvidersPublic } from "@/lib/api-providers";
import { isAiAdapter } from "@/lib/providers/adapters";
import { isImageAdapter } from "@/lib/providers/images";
import { isSearchAdapter, SEARCH_ADAPTER_INFO } from "@/lib/providers/search";
import { assertPublicHttpUrl } from "@/lib/safe-url";

/**
 * Admin-managed API providers (Batch E4a: PostgreSQL). The PG admin role
 * is re-checked in the query/write helpers; keys are stored only as
 * AES-256-GCM ciphertext and leave here masked at most — never in a
 * response, a log row or an error.
 */
export async function GET() {
  const auth = await requireAdmin();
  if ("error" in auth) return NextResponse.json({ error: auth.error.message }, { status: auth.error.status });
  try {
    return NextResponse.json({ providers: await listProvidersPublic(auth.adminId), encryptionConfigured: isEncryptionConfigured() });
  } catch (err) {
    const db = await import("@/lib/db/usage-content");
    if (err instanceof db.UsageContentError) return NextResponse.json({ error: err.message }, { status: err.status });
    return NextResponse.json({ error: "Could not load providers" }, { status: 500 });
  }
}

export async function POST(request: Request) {
  const auth = await requireAdmin();
  if ("error" in auth) return NextResponse.json({ error: auth.error.message }, { status: auth.error.status });

  const body = (await readJson(request, 10_000)) as Record<string, unknown> | null;
  if (!body || typeof body !== "object") return NextResponse.json({ error: "Invalid request" }, { status: 400 });

  const name = String(body.name ?? "").trim().slice(0, 80);
  const adapter = String(body.adapter ?? "").slice(0, 60);
  const kind = body.kind === "image" ? "image" : body.kind === "search" ? "search" : "ai";
  const model = String(body.model ?? "").trim().slice(0, 120);
  const baseUrlRaw = String(body.base_url ?? "").trim().slice(0, 1_000);
  const apiKey = String(body.api_key ?? "").trim();
  const priority = Number.isFinite(Number(body.priority)) ? Math.max(0, Math.min(10000, Math.floor(Number(body.priority)))) : 100;
  const dailyLimit = body.daily_limit === "" || body.daily_limit == null ? null : Math.max(0, Math.min(2_000_000_000, Math.floor(Number(body.daily_limit))));
  const monthlyLimit = body.monthly_limit === "" || body.monthly_limit == null ? null : Math.max(0, Math.min(2_000_000_000, Math.floor(Number(body.monthly_limit))));

  if (!name) return NextResponse.json({ error: "Name is required" }, { status: 400 });
  if (apiKey.length > 4_000) return NextResponse.json({ error: "API key is too long" }, { status: 400 });
  const adapterOk = kind === "ai" ? isAiAdapter(adapter) : kind === "image" ? isImageAdapter(adapter) : isSearchAdapter(adapter);
  if (!adapterOk) return NextResponse.json({ error: "Unsupported adapter" }, { status: 400 });
  if (kind === "ai" && !model) return NextResponse.json({ error: "Model is required" }, { status: 400 });
  const searchInfo = kind === "search" && isSearchAdapter(adapter) ? SEARCH_ADAPTER_INFO[adapter] : null;
  if (searchInfo?.needsEngineId && !model) return NextResponse.json({ error: "The search engine id is required (put it in the Model field)" }, { status: 400 });
  if (searchInfo?.needsBaseUrl && !baseUrlRaw) return NextResponse.json({ error: "A base URL is required for this search type" }, { status: 400 });
  if (!apiKey && !(searchInfo && !searchInfo.needsKey)) return NextResponse.json({ error: "API key is required" }, { status: 400 });
  if (!isEncryptionConfigured()) {
    return NextResponse.json(
      { error: "PROVIDER_KEY_ENCRYPTION_SECRET is not set on the server (add it in the server panel's environment variables, then restart the app)." },
      { status: 400 }
    );
  }
  if ((dailyLimit !== null && Number.isNaN(dailyLimit)) || (monthlyLimit !== null && Number.isNaN(monthlyLimit))) {
    return NextResponse.json({ error: "Limits must be numbers" }, { status: 400 });
  }

  let baseUrl: string | null = null;
  if (baseUrlRaw) {
    try {
      baseUrl = assertPublicHttpUrl(baseUrlRaw).toString().replace(/\/+$/, "");
    } catch {
      // Fixed copy: the validator's detail names internal-address rules.
      return NextResponse.json({ error: "Base URL must be a public http(s) address." }, { status: 400 });
    }
  }

  const db = await import("@/lib/db/usage-content");
  try {
    const id = await db.createProviderPg(auth.adminId, {
      name,
      kind,
      adapter,
      baseUrl,
      model: kind === "ai" || searchInfo?.needsEngineId ? model : null,
      apiKeyEncrypted: apiKey ? encryptProviderKey(apiKey) : null,
      priority,
      dailyLimit,
      monthlyLimit,
      notes: body.notes ? String(body.notes).slice(0, 500) : null,
    });
    return NextResponse.json({ ok: true, id });
  } catch (err) {
    if (err instanceof db.UsageContentError) return NextResponse.json({ error: err.message }, { status: err.status });
    return NextResponse.json({ error: "Could not save provider" }, { status: 500 });
  }
}
