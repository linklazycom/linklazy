import { safeFetch, SafeFetchError } from "@/lib/safe-fetch";
import { decryptSecret, encryptSecret, maskSecret } from "@/lib/provider-crypto";
import { buildAiRequest, isAiAdapter, parseAiResponse, type AiAdapterId, type AiTurn } from "@/lib/providers/adapters";
import { buildImageSearchRequest, isImageAdapter, parseImageResponse, type StockImage } from "@/lib/providers/images";
import { buildSearchRequest, isSearchAdapter, parseSearchResponse, type SearchHit } from "@/lib/providers/search";
import { createHash } from "node:crypto";
import { EXTERNAL_APIS_FLAG, getFlags } from "@/lib/feature-flags";
import { sanitizeError } from "@/lib/task-utils";

/**
 * Server-only orchestration for admin-managed API providers.
 *  - keys are stored AES-256-GCM encrypted (lib/provider-crypto.ts) and are
 *    never returned to the browser (only a masked hint)
 *  - every outbound call goes through safeFetch (SSRF-safe)
 *  - global kill switch + per-feature kill switch + per-provider on/off
 *  - per-provider daily / monthly call limits, priority order, automatic fallback
 *  - every call is logged WITHOUT prompts or keys
 *
 * Batch E4a: AdminBolt PostgreSQL only (lib/db/usage-content.ts,
 * lazy-imported). The encrypted key column is read only on this
 * server-side call path; provider error text is exact-key-redacted
 * (plain and URL-encoded) before it can reach a log row or a response,
 * on top of sanitizeError's key-shaped-token redaction.
 */

export interface ProviderRow {
  id: string;
  name: string;
  kind: "ai" | "search" | "image";
  adapter: string;
  base_url: string | null;
  model: string | null;
  api_key_encrypted: string | null;
  priority: number;
  enabled: boolean;
  daily_limit: number | null;
  monthly_limit: number | null;
  notes: string | null;
  created_at: string;
  updated_at: string;
}

/** What the admin UI is allowed to see (never the key, only a hint that one is stored). */
export interface ProviderPublic extends Omit<ProviderRow, "api_key_encrypted"> {
  has_key: boolean;
  key_hint: string | null;
  used_today: number;
  used_month: number;
}

function masterSecret(): string {
  return process.env.PROVIDER_KEY_ENCRYPTION_SECRET ?? "";
}

export function isEncryptionConfigured(): boolean {
  return masterSecret().trim().length >= 16;
}

/** Encrypts a new key for storage. Throws a clear error if the master secret is missing. */
export function encryptProviderKey(plainKey: string): string {
  return encryptSecret(plainKey, masterSecret());
}

function startOfUtcDay(): Date {
  const d = new Date();
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}
function startOfUtcMonth(): Date {
  const d = new Date();
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
}

const db = () => import("@/lib/db/usage-content");

async function countUsage(providerId: string, since: Date): Promise<number> {
  return (await db()).countProviderUsagePg(providerId, since);
}

/**
 * Removes the provider's exact key from error text. sanitizeError alone
 * redacts key-SHAPED tokens, but a short key (or one echoed inside a
 * URL) could survive it, so the known secret is stripped first.
 */
function redactSecret(text: string, secret: string | null): string {
  if (!secret) return text;
  let out = text.split(secret).join("[redacted]");
  const encoded = encodeURIComponent(secret);
  if (encoded !== secret) out = out.split(encoded).join("[redacted]");
  return out;
}

function attemptError(err: unknown, secret: string | null): Error {
  if (err instanceof SafeFetchError) return new Error(redactSecret(`Request failed (${err.code}): ${err.message}`, secret));
  return new Error(redactSecret(err instanceof Error ? err.message : "error", secret));
}

/** Admin only: the PG role is re-checked in listProviderRowsPg; keys leave here masked at most. */
export async function listProvidersPublic(adminId: string): Promise<ProviderPublic[]> {
  const rows: ProviderRow[] = await (await db()).listProviderRowsPg(adminId);
  const out: ProviderPublic[] = [];
  for (const row of rows) {
    let keyHint: string | null = null;
    if (row.api_key_encrypted && isEncryptionConfigured()) {
      try {
        keyHint = maskSecret(decryptSecret(row.api_key_encrypted, masterSecret()));
      } catch {
        keyHint = "(unreadable — re-enter key)";
      }
    }
    const { api_key_encrypted, ...rest } = row;
    out.push({
      ...rest,
      has_key: !!api_key_encrypted,
      key_hint: keyHint,
      used_today: await countUsage(row.id, startOfUtcDay()),
      used_month: await countUsage(row.id, startOfUtcMonth()),
    });
  }
  return out;
}

async function logUsage(entry: {
  providerId: string | null;
  providerName: string;
  feature: string;
  userId?: string | null;
  ok: boolean;
  status?: number | null;
  inputTokens?: number | null;
  outputTokens?: number | null;
  error?: string | null;
  durationMs: number;
}) {
  try {
    await (await db()).logProviderUsagePg({
      providerId: entry.providerId,
      providerName: entry.providerName,
      feature: entry.feature,
      userId: entry.userId ?? null,
      ok: entry.ok,
      status: entry.status ?? null,
      inputTokens: entry.inputTokens ?? null,
      outputTokens: entry.outputTokens ?? null,
      error: entry.error ? sanitizeError(entry.error) : null,
      durationMs: entry.durationMs,
    });
  } catch {
    // Logging must never break the feature that called us.
  }
}

export type AiUnavailableCode = "disabled" | "not_configured" | "all_failed";

export class AiUnavailableError extends Error {
  code: AiUnavailableCode;
  constructor(code: AiUnavailableCode, message: string) {
    super(message);
    this.name = "AiUnavailableError";
    this.code = code;
  }
}

export interface CallAiInput {
  /** The feature flag key, e.g. "feature_ai_content". Used for the kill switch and the usage log. */
  feature: string;
  system?: string;
  messages: AiTurn[];
  maxTokens?: number;
  temperature?: number;
  userId?: string | null;
}

export interface CallAiResult {
  text: string;
  providerName: string;
  model: string;
  inputTokens: number | null;
  outputTokens: number | null;
}

interface AttemptResult {
  ok: true;
  text: string;
  inputTokens: number | null;
  outputTokens: number | null;
}

async function attemptProvider(
  provider: ProviderRow,
  input: { system?: string; messages: AiTurn[]; maxTokens: number; temperature?: number }
): Promise<AttemptResult> {
  if (!isAiAdapter(provider.adapter)) throw new Error(`Unsupported adapter "${provider.adapter}"`);
  if (!provider.api_key_encrypted) throw new Error("No API key saved");
  if (!provider.model) throw new Error("No model set");

  const apiKey = decryptSecret(provider.api_key_encrypted, masterSecret());
  const req = buildAiRequest({
    adapter: provider.adapter as AiAdapterId,
    baseUrl: provider.base_url,
    apiKey,
    model: provider.model,
    system: input.system,
    messages: input.messages,
    maxTokens: input.maxTokens,
    temperature: input.temperature,
  });

  let res;
  try {
    res = await safeFetch(req.url, {
      method: "POST",
      headers: req.headers,
      body: req.body,
      timeoutMs: 60_000,
      maxBytes: 1024 * 1024,
      maxRedirects: 0, // an API endpoint that redirects is suspicious; do not follow
    });
  } catch (err) {
    throw attemptError(err, apiKey);
  }

  if (!res.ok) {
    // Provider error bodies can echo input; keep only a short sanitized snippet.
    throw new Error(`HTTP ${res.status}: ${sanitizeError(redactSecret(res.text, apiKey), 160)}`);
  }

  let json: unknown;
  try {
    json = JSON.parse(res.text);
  } catch {
    throw new Error("The provider returned a non-JSON response.");
  }
  const parsed = parseAiResponse(provider.adapter as AiAdapterId, json);
  return { ok: true, ...parsed };
}

/**
 * The single entry point features use to call an AI model. Respects the
 * kill switches, provider priority, limits and fallback. Throws
 * AiUnavailableError (never a raw provider error) so callers can show a
 * clean message and — importantly — NOT charge the user.
 */
export async function callAi(input: CallAiInput): Promise<CallAiResult> {
  const flags = await getFlags([EXTERNAL_APIS_FLAG, input.feature]);
  if (!flags[EXTERNAL_APIS_FLAG] || !flags[input.feature]) {
    throw new AiUnavailableError("disabled", "This feature is currently switched off.");
  }
  if (!isEncryptionConfigured()) {
    throw new AiUnavailableError("not_configured", "AI is not set up yet.");
  }

  const providers: ProviderRow[] = await (await db()).listEnabledProvidersPg("ai");
  if (providers.length === 0) throw new AiUnavailableError("not_configured", "AI is not set up yet.");

  const maxTokens = input.maxTokens ?? 1000;
  let attempted = 0;

  for (const provider of providers) {
    if (provider.daily_limit !== null && (await countUsage(provider.id, startOfUtcDay())) >= provider.daily_limit) continue;
    if (provider.monthly_limit !== null && (await countUsage(provider.id, startOfUtcMonth())) >= provider.monthly_limit) continue;

    attempted++;
    const started = Date.now();
    try {
      const r = await attemptProvider(provider, {
        system: input.system,
        messages: input.messages,
        maxTokens,
        temperature: input.temperature,
      });
      await logUsage({
        providerId: provider.id,
        providerName: provider.name,
        feature: input.feature,
        userId: input.userId,
        ok: true,
        inputTokens: r.inputTokens,
        outputTokens: r.outputTokens,
        durationMs: Date.now() - started,
      });
      return { text: r.text, providerName: provider.name, model: provider.model ?? "", inputTokens: r.inputTokens, outputTokens: r.outputTokens };
    } catch (err) {
      await logUsage({
        providerId: provider.id,
        providerName: provider.name,
        feature: input.feature,
        userId: input.userId,
        ok: false,
        error: err instanceof Error ? err.message : "error",
        durationMs: Date.now() - started,
      });
    }
  }

  throw new AiUnavailableError(
    "all_failed",
    attempted === 0 ? "AI usage limit reached for now. Please try again later." : "AI is temporarily unavailable. Please try again."
  );
}

// ---------------------------------------------------------------------------
// Stock images (Batch 15)
// ---------------------------------------------------------------------------

async function attemptImageProvider(provider: ProviderRow, query: string): Promise<StockImage[]> {
  if (!isImageAdapter(provider.adapter)) throw new Error(`Unsupported adapter "${provider.adapter}"`);
  if (!provider.api_key_encrypted) throw new Error("No API key saved");

  const apiKey = decryptSecret(provider.api_key_encrypted, masterSecret());
  const req = buildImageSearchRequest({
    adapter: provider.adapter,
    apiKey,
    query,
    baseUrl: provider.base_url,
  });

  let res;
  try {
    res = await safeFetch(req.url, { method: "GET", headers: req.headers, timeoutMs: 15_000, maxBytes: 1024 * 1024, maxRedirects: 0 });
  } catch (err) {
    throw attemptError(err, apiKey);
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${sanitizeError(redactSecret(res.text, apiKey), 160)}`);

  let json: unknown;
  try {
    json = JSON.parse(res.text);
  } catch {
    throw new Error("The provider returned a non-JSON response.");
  }
  return parseImageResponse(provider.adapter, json);
}

// Small per-instance cache: saves free-tier quota and satisfies providers that ask for caching.
const IMAGE_CACHE_TTL_MS = 10 * 60_000;
const IMAGE_CACHE_MAX = 100;
const imageCache = new Map<string, { at: number; images: StockImage[] }>();

/**
 * Searches stock photos through the admin-managed image providers (kill switches, priority, limits and
 * fallback like callAi). Throws AiUnavailableError when nothing could answer. Results are only links and
 * previews: no image is downloaded or stored here.
 */
export async function searchStockImages(input: { query: string; userId?: string | null }): Promise<StockImage[]> {
  const feature = "feature_ai_content";
  const flags = await getFlags([EXTERNAL_APIS_FLAG, feature]);
  if (!flags[EXTERNAL_APIS_FLAG] || !flags[feature]) {
    throw new AiUnavailableError("disabled", "Stock image search is currently switched off.");
  }
  if (!isEncryptionConfigured()) throw new AiUnavailableError("not_configured", "Stock image search is not set up yet.");

  const cacheKey = input.query.toLowerCase();
  const hit = imageCache.get(cacheKey);
  if (hit && Date.now() - hit.at < IMAGE_CACHE_TTL_MS) return hit.images;

  const providers: ProviderRow[] = await (await db()).listEnabledProvidersPg("image");
  if (providers.length === 0) throw new AiUnavailableError("not_configured", "Stock image search is not set up yet.");

  let attempted = 0;
  for (const provider of providers) {
    if (provider.daily_limit !== null && (await countUsage(provider.id, startOfUtcDay())) >= provider.daily_limit) continue;
    if (provider.monthly_limit !== null && (await countUsage(provider.id, startOfUtcMonth())) >= provider.monthly_limit) continue;

    attempted++;
    const started = Date.now();
    try {
      const images = await attemptImageProvider(provider, input.query);
      await logUsage({ providerId: provider.id, providerName: provider.name, feature: "stock_images", userId: input.userId, ok: true, durationMs: Date.now() - started });
      if (imageCache.size >= IMAGE_CACHE_MAX) imageCache.delete(imageCache.keys().next().value as string);
      imageCache.set(cacheKey, { at: Date.now(), images });
      return images;
    } catch (err) {
      await logUsage({ providerId: provider.id, providerName: provider.name, feature: "stock_images", userId: input.userId, ok: false, error: err instanceof Error ? err.message : "error", durationMs: Date.now() - started });
    }
  }

  throw new AiUnavailableError(
    "all_failed",
    attempted === 0 ? "Stock image search limit reached for now. Please try again later." : "Stock image search is temporarily unavailable. Please try again."
  );
}

// ---------------------------------------------------------------------------
// Web search (Batch 16): official search APIs only, never scraping
// ---------------------------------------------------------------------------

async function attemptSearchProvider(provider: ProviderRow, query: string, maxResults: number): Promise<SearchHit[]> {
  if (!isSearchAdapter(provider.adapter)) throw new Error(`Unsupported adapter "${provider.adapter}"`);
  const apiKey = provider.api_key_encrypted ? decryptSecret(provider.api_key_encrypted, masterSecret()) : null;
  const req = buildSearchRequest({ adapter: provider.adapter, baseUrl: provider.base_url, apiKey, engineId: provider.model, query, maxResults });

  let res;
  try {
    res = await safeFetch(req.url, { method: req.method, headers: req.headers, body: req.body, timeoutMs: 20_000, maxBytes: 1024 * 1024, maxRedirects: 0 });
  } catch (err) {
    throw attemptError(err, apiKey);
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${sanitizeError(redactSecret(res.text, apiKey), 160)}`);

  let json: unknown;
  try {
    json = JSON.parse(res.text);
  } catch {
    throw new Error("The provider returned a non-JSON response.");
  }
  return parseSearchResponse(provider.adapter, json, maxResults);
}

export interface SearchWebInput {
  query: string;
  /** Feature flag key for the kill switch and the usage log, e.g. "feature_opportunity_finder". */
  feature: string;
  userId?: string | null;
  maxResults?: number;
  /** How long a saved answer for the same phrase may be reused. 0 = never reuse. */
  cacheTtlMs?: number;
}
export interface SearchWebResult {
  hits: SearchHit[];
  providerName: string;
  fromCache: boolean;
}

const searchCacheKey = (query: string, max: number) => createHash("sha256").update(`v1|${max}|${query.replace(/\s+/g, " ").trim().toLowerCase()}`).digest("hex");

/**
 * The single entry point features use to search the web. Respects the kill switches, provider priority, daily and
 * monthly limits and fallback (like callAi). A saved answer for the same phrase is reused for `cacheTtlMs` so the free
 * quota is not spent twice; a reused answer costs no provider call and is not counted. Throws AiUnavailableError when
 * nothing could answer, so callers can show a clean message and NOT charge the user.
 */
export async function searchWeb(input: SearchWebInput): Promise<SearchWebResult> {
  const flags = await getFlags([EXTERNAL_APIS_FLAG, input.feature]);
  if (!flags[EXTERNAL_APIS_FLAG] || !flags[input.feature]) {
    throw new AiUnavailableError("disabled", "This feature is currently switched off.");
  }
  if (!isEncryptionConfigured()) throw new AiUnavailableError("not_configured", "Web search is not set up yet.");

  const max = Math.max(1, Math.min(10, Math.floor(input.maxResults ?? 10)));
  const store = await db();
  const key = searchCacheKey(input.query, max);
  const ttl = input.cacheTtlMs ?? 0;

  if (ttl > 0) {
    // The cache is an optimisation: a cache failure never blocks a live search.
    const cached = await store.getSearchCachePg(key).catch(() => null);
    if (cached && Date.now() - cached.createdAt.getTime() < ttl && Array.isArray(cached.results)) {
      return { hits: cached.results as SearchHit[], providerName: cached.provider || "cache", fromCache: true };
    }
  }

  const providers: ProviderRow[] = await store.listEnabledProvidersPg("search");
  if (providers.length === 0) throw new AiUnavailableError("not_configured", "Web search is not set up yet.");

  let attempted = 0;
  for (const provider of providers) {
    if (provider.daily_limit !== null && (await countUsage(provider.id, startOfUtcDay())) >= provider.daily_limit) continue;
    if (provider.monthly_limit !== null && (await countUsage(provider.id, startOfUtcMonth())) >= provider.monthly_limit) continue;

    attempted++;
    const started = Date.now();
    try {
      const hits = await attemptSearchProvider(provider, input.query, max);
      await logUsage({ providerId: provider.id, providerName: provider.name, feature: input.feature, userId: input.userId, ok: true, durationMs: Date.now() - started });
      if (ttl > 0) {
        await store.saveSearchCachePg(key, hits, provider.name).catch(() => undefined);
      }
      return { hits, providerName: provider.name, fromCache: false };
    } catch (err) {
      await logUsage({ providerId: provider.id, providerName: provider.name, feature: input.feature, userId: input.userId, ok: false, error: err instanceof Error ? err.message : "error", durationMs: Date.now() - started });
    }
  }

  throw new AiUnavailableError(
    "all_failed",
    attempted === 0 ? "Web search limit reached for now. Please try again later." : "Web search is temporarily unavailable. Please try again."
  );
}

/** Admin "Test connection": one tiny call, ignores the enabled flag and the kill switches. */
export async function testProvider(providerId: string): Promise<{ ok: boolean; ms: number; message: string }> {
  if (!isEncryptionConfigured()) {
    return { ok: false, ms: 0, message: "PROVIDER_KEY_ENCRYPTION_SECRET is not set on the server." };
  }
  const provider: ProviderRow | null = await (await db()).getProviderRowPg(providerId);
  if (!provider) return { ok: false, ms: 0, message: "Provider not found." };
  if (provider.kind === "image") {
    const started = Date.now();
    try {
      const images = await attemptImageProvider(provider, "nature");
      const ms = Date.now() - started;
      await logUsage({ providerId: provider.id, providerName: provider.name, feature: "provider_test", ok: true, durationMs: ms });
      return { ok: true, ms, message: images.length > 0 ? "Connected successfully." : "Connected, but the test search returned no photos." };
    } catch (err) {
      const ms = Date.now() - started;
      const message = sanitizeError(err);
      await logUsage({ providerId: provider.id, providerName: provider.name, feature: "provider_test", ok: false, error: message, durationMs: ms });
      return { ok: false, ms, message };
    }
  }
  if (provider.kind === "search") {
    const started = Date.now();
    try {
      const hits = await attemptSearchProvider(provider, "guest post guidelines", 1);
      const ms = Date.now() - started;
      await logUsage({ providerId: provider.id, providerName: provider.name, feature: "provider_test", ok: true, durationMs: ms });
      return { ok: true, ms, message: hits.length > 0 ? "Connected successfully." : "Connected, but the test search returned no results." };
    } catch (err) {
      const ms = Date.now() - started;
      const message = sanitizeError(err);
      await logUsage({ providerId: provider.id, providerName: provider.name, feature: "provider_test", ok: false, error: message, durationMs: ms });
      return { ok: false, ms, message };
    }
  }
  if (provider.kind !== "ai") return { ok: false, ms: 0, message: "Test is only available for AI, image and search providers." };

  const started = Date.now();
  try {
    const r = await attemptProvider(provider, {
      system: "You are a connectivity test. Reply with exactly one word.",
      messages: [{ role: "user", content: "Reply with the word: ok" }],
      maxTokens: 128,
    });
    const ms = Date.now() - started;
    await logUsage({ providerId: provider.id, providerName: provider.name, feature: "provider_test", ok: true, inputTokens: r.inputTokens, outputTokens: r.outputTokens, durationMs: ms });
    return { ok: true, ms, message: "Connected successfully." };
  } catch (err) {
    const ms = Date.now() - started;
    const message = sanitizeError(err);
    await logUsage({ providerId: provider.id, providerName: provider.name, feature: "provider_test", ok: false, error: message, durationMs: ms });
    return { ok: false, ms, message };
  }
}
