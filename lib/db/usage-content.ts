import { and, asc, count, desc, eq, gte, inArray, ne, sql } from "drizzle-orm";
import { getDb } from "./client";
import {
  adminLogs,
  apiProviders,
  apiUsageLog,
  contentDocuments,
  profiles,
  projects,
  searchCache,
  siteSettings,
  usageCharges,
} from "./schema";
import { authUser } from "@/lib/auth/schema";
import { usageChargeRefundTx, usageDayStartUtc } from "./money/usage";
import type { Tx } from "./money/wallet";
import { USAGE_SETTING_KEYS } from "@/lib/usage/pricing";
import { DOC_MAX_PER_USER } from "@/lib/content/kinds";
import type { DocumentPatch, NewDocument } from "@/lib/content/documents";
import { sanitizeError } from "@/lib/task-utils";

/**
 * Usage pricing / API providers / AI Content Studio on AdminBolt
 * PostgreSQL (Batch E4a). Server-only: callers lazy-import this module,
 * so the pg driver never loads at route-module import time and the pure
 * pricing/prompt tests stay database-free.
 *
 * There is no row-level security on this connection, so the checks the
 * old policies made are explicit here:
 *  - every admin entry point re-checks the actor against PG `profiles`
 *    (role admin, neither banned nor suspended); writes do it inside the
 *    transaction with the profile row locked, and the admin_logs row the
 *    old code wrote is written in that same transaction;
 *  - content documents and project context are always filtered by the
 *    signed-in user id, so someone else's row is simply not found;
 *  - field sets are explicit allowlists — no caller-supplied column
 *    names, no generic table/setting proxy.
 *
 * Provider keys: `api_key_encrypted` is selected ONLY by the
 * server-side provider-row readers below (lib/api-providers.ts decrypts
 * in memory for the outbound call and exposes a masked hint at most).
 * Admin pages/stats never select it, admin_logs never contain it, and
 * errors thrown here never embed row values.
 */

export class UsageContentError extends Error {
  status: number;
  field?: string;
  constructor(message: string, status = 400, field?: string) {
    super(message);
    this.status = status;
    this.field = field;
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const iso = (d: Date | null) => d?.toISOString() ?? null;

function pgCode(err: unknown): string | undefined {
  const e = err as { code?: string; cause?: { code?: string } } | null;
  return e?.cause?.code ?? e?.code;
}

/** Role + ban/suspension re-check, profile row locked for the write tx. */
async function requireAdminTx(tx: Tx, adminId: string): Promise<void> {
  if (!UUID_RE.test(adminId ?? "")) throw new UsageContentError("Forbidden", 403);
  const [row] = await tx
    .select({ role: profiles.role, isBanned: profiles.isBanned, isSuspended: profiles.isSuspended })
    .from(profiles)
    .where(eq(profiles.id, adminId))
    .for("update");
  if (!row || row.role !== "admin" || row.isBanned || row.isSuspended) {
    throw new UsageContentError("Forbidden", 403);
  }
}

/** Same check for reads and for routes whose work is outside the DB. */
export async function assertUsageAdminPg(adminId: string): Promise<void> {
  if (!UUID_RE.test(adminId ?? "")) throw new UsageContentError("Forbidden", 403);
  const [row] = await getDb()
    .select({ role: profiles.role, isBanned: profiles.isBanned, isSuspended: profiles.isSuspended })
    .from(profiles)
    .where(eq(profiles.id, adminId))
    .limit(1);
  if (!row || row.role !== "admin" || row.isBanned || row.isSuspended) {
    throw new UsageContentError("Forbidden", 403);
  }
}

async function logTx(tx: Tx, adminId: string, action: string, targetTable: string, targetId: string | null, metadata: unknown): Promise<void> {
  await tx.insert(adminLogs).values({ adminId, action, targetTable, targetId, metadata });
}

/* ------------------------------ usage quote ------------------------------ */

/** Today's counted uses (UTC, database clock — same window the debit uses) + wallet balance, own rows only. */
export async function getUsageQuoteDataPg(userId: string, action: string): Promise<{ usedToday: number; balance: number | null }> {
  const db = getDb();
  const [[used], [profile]] = await Promise.all([
    db
      .select({ n: count() })
      .from(usageCharges)
      .where(
        and(
          eq(usageCharges.userId, userId),
          eq(usageCharges.action, action),
          inArray(usageCharges.status, ["charged", "free"]),
          gte(usageCharges.createdAt, usageDayStartUtc())
        )
      ),
    db.select({ walletBalance: profiles.walletBalance }).from(profiles).where(eq(profiles.id, userId)).limit(1),
  ]);
  return { usedToday: used?.n ?? 0, balance: typeof profile?.walletBalance === "number" ? profile.walletBalance : null };
}

/* --------------------------- admin usage pricing -------------------------- */

export async function getAdminUsagePricingPg(adminId: string) {
  await assertUsageAdminPg(adminId);
  const db = getDb();
  const since = new Date();
  since.setUTCDate(since.getUTCDate() - 30);
  const [recent, stats] = await Promise.all([
    db
      .select({
        id: usageCharges.id,
        user_id: usageCharges.userId,
        action: usageCharges.action,
        amount: usageCharges.amount,
        status: usageCharges.status,
        created_at: usageCharges.createdAt,
        refunded_at: usageCharges.refundedAt,
        full_name: profiles.fullName,
        email: authUser.email,
      })
      .from(usageCharges)
      .leftJoin(profiles, eq(profiles.id, usageCharges.userId))
      .leftJoin(authUser, eq(authUser.id, usageCharges.userId))
      .orderBy(desc(usageCharges.createdAt))
      .limit(50),
    // Aggregated in the database: the old page read up to 20,000 rows and
    // counted in memory, silently truncating a busy month.
    db
      .select({
        action: usageCharges.action,
        status: usageCharges.status,
        n: count(),
        amount: sql<string>`coalesce(sum(${usageCharges.amount}), 0)`,
      })
      .from(usageCharges)
      .where(gte(usageCharges.createdAt, since))
      .groupBy(usageCharges.action, usageCharges.status),
  ]);
  return {
    recent: recent.map((r) => ({ ...r, created_at: iso(r.created_at), refunded_at: iso(r.refunded_at) })),
    stats: stats.map((s) => ({ action: s.action, status: s.status, n: s.n, amount: Number(s.amount) || 0 })),
  };
}

/** Price list + master switch: only the known usage setting keys, one transaction with the admin log. */
export async function saveUsagePricingPg(
  adminId: string,
  rows: { key: string; value: number }[],
  metadata: { enabled: boolean; prices: Record<string, number>; freePerDay: Record<string, number> }
): Promise<void> {
  if (rows.length === 0 || rows.some((r) => !USAGE_SETTING_KEYS.includes(r.key) || !Number.isInteger(r.value))) {
    throw new UsageContentError("Invalid request.", 400);
  }
  await getDb().transaction(async (tx) => {
    await requireAdminTx(tx, adminId);
    for (const row of rows) {
      await tx
        .insert(siteSettings)
        .values({ key: row.key, value: row.value, updatedBy: adminId, updatedAt: new Date() })
        .onConflictDoUpdate({
          target: siteSettings.key,
          set: { value: row.value, updatedBy: adminId, updatedAt: new Date() },
        });
    }
    await logTx(tx, adminId, "usage_pricing_update", "site_settings", null, metadata);
  });
}

/**
 * Admin refund of one usage charge, atomically: admin re-check, the
 * exactly-once refund (lib/db/money/usage.ts) and the admin log commit
 * together or not at all. Pressing Refund twice returns the money once.
 */
export async function adminRefundUsageChargePg(adminId: string, chargeId: string): Promise<void> {
  await getDb().transaction(async (tx) => {
    await requireAdminTx(tx, adminId);
    if (!UUID_RE.test(chargeId ?? "")) throw new UsageContentError("Charge not found.", 404);
    const [before] = await tx
      .select({ id: usageCharges.id, userId: usageCharges.userId, action: usageCharges.action, amount: usageCharges.amount, status: usageCharges.status })
      .from(usageCharges)
      .where(eq(usageCharges.id, chargeId))
      .for("update");
    if (!before) throw new UsageContentError("Charge not found.", 404);
    const refund = await usageChargeRefundTx(tx, before.id, "refunded by admin");
    if (!refund.r_ok) throw new UsageContentError("The refund failed. Nothing was changed; please try again.", 500);
    await logTx(tx, adminId, "usage_charge_refund", "usage_charges", before.id, {
      user_id: before.userId,
      action: before.action,
      amount: before.amount,
      previous_status: before.status,
    });
  });
}

/* ------------------------------ API providers ----------------------------- */

/** Full provider row INCLUDING the encrypted key — server-side call path only, never a response. */
export interface ApiProviderRowPg {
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

type ProviderDbRow = typeof apiProviders.$inferSelect;
const toProviderRow = (r: ProviderDbRow): ApiProviderRowPg => ({
  id: r.id,
  name: r.name,
  kind: r.kind as ApiProviderRowPg["kind"],
  adapter: r.adapter,
  base_url: r.baseUrl,
  model: r.model,
  api_key_encrypted: r.apiKeyEncrypted,
  priority: r.priority,
  enabled: r.enabled,
  daily_limit: r.dailyLimit,
  monthly_limit: r.monthlyLimit,
  notes: r.notes,
  created_at: r.createdAt.toISOString(),
  updated_at: r.updatedAt.toISOString(),
});

/** All providers (admin list; the caller strips/masks the key before anything leaves the server). */
export async function listProviderRowsPg(adminId: string): Promise<ApiProviderRowPg[]> {
  await assertUsageAdminPg(adminId);
  const rows = await getDb()
    .select()
    .from(apiProviders)
    .orderBy(asc(apiProviders.kind), asc(apiProviders.priority), asc(apiProviders.createdAt))
    .limit(200);
  return rows.map(toProviderRow);
}

/** Enabled providers of one kind, priority order (the outbound-call path). */
export async function listEnabledProvidersPg(kind: "ai" | "search" | "image"): Promise<ApiProviderRowPg[]> {
  const rows = await getDb()
    .select()
    .from(apiProviders)
    .where(and(eq(apiProviders.kind, kind), eq(apiProviders.enabled, true)))
    .orderBy(asc(apiProviders.priority), asc(apiProviders.createdAt))
    .limit(100);
  return rows.map(toProviderRow);
}

export async function getProviderRowPg(providerId: string): Promise<ApiProviderRowPg | null> {
  if (!UUID_RE.test(providerId ?? "")) return null;
  const [row] = await getDb().select().from(apiProviders).where(eq(apiProviders.id, providerId)).limit(1);
  return row ? toProviderRow(row) : null;
}

/** Counted calls since a moment (admin connection tests never spend the limit). */
export async function countProviderUsagePg(providerId: string, since: Date): Promise<number> {
  const [row] = await getDb()
    .select({ n: count() })
    .from(apiUsageLog)
    .where(and(eq(apiUsageLog.providerId, providerId), ne(apiUsageLog.feature, "provider_test"), gte(apiUsageLog.createdAt, since)));
  return row?.n ?? 0;
}

/** One usage-log row. The error arrives already key-redacted; sanitised again here as defence in depth. */
export async function logProviderUsagePg(entry: {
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
}): Promise<void> {
  await getDb().insert(apiUsageLog).values({
    providerId: entry.providerId && UUID_RE.test(entry.providerId) ? entry.providerId : null,
    providerName: entry.providerName.slice(0, 80),
    feature: entry.feature.slice(0, 80),
    userId: entry.userId && UUID_RE.test(entry.userId) ? entry.userId : null,
    ok: entry.ok,
    httpStatus: entry.status ?? null,
    inputTokens: entry.inputTokens ?? null,
    outputTokens: entry.outputTokens ?? null,
    error: entry.error ? sanitizeError(entry.error) : null,
    durationMs: Math.max(0, Math.floor(entry.durationMs)),
  });
}

export async function getSearchCachePg(cacheKey: string): Promise<{ results: unknown; provider: string; createdAt: Date } | null> {
  const [row] = await getDb()
    .select({ results: searchCache.results, provider: searchCache.provider, createdAt: searchCache.createdAt })
    .from(searchCache)
    .where(eq(searchCache.cacheKey, cacheKey))
    .limit(1);
  return row ?? null;
}

export async function saveSearchCachePg(cacheKey: string, results: unknown, provider: string): Promise<void> {
  await getDb()
    .insert(searchCache)
    .values({ cacheKey, results, provider: provider.slice(0, 80), createdAt: new Date() })
    .onConflictDoUpdate({
      target: searchCache.cacheKey,
      set: { results, provider: provider.slice(0, 80), createdAt: new Date() },
    });
}

export interface NewProviderPg {
  name: string;
  kind: "ai" | "search" | "image";
  adapter: string;
  baseUrl: string | null;
  model: string | null;
  /** AES-256-GCM ciphertext from lib/provider-crypto.ts — never a plain key. */
  apiKeyEncrypted: string | null;
  priority: number;
  dailyLimit: number | null;
  monthlyLimit: number | null;
  notes: string | null;
}

export async function createProviderPg(adminId: string, input: NewProviderPg): Promise<string> {
  try {
    return await getDb().transaction(async (tx) => {
      await requireAdminTx(tx, adminId);
      const [row] = await tx
        .insert(apiProviders)
        .values({ ...input, enabled: false, createdBy: adminId }) // new providers start OFF; the admin tests then enables
        .returning({ id: apiProviders.id });
      // Audit trail: name/adapter/kind only — never the key, encrypted or not.
      await logTx(tx, adminId, "api_provider_created", "api_providers", row.id, { name: input.name, adapter: input.adapter, kind: input.kind });
      return row.id;
    });
  } catch (err) {
    if (pgCode(err) === "23505") throw new UsageContentError("A provider with this name already exists", 409);
    throw err;
  }
}

/** Explicit allowlist; `apiKeyEncrypted` is ciphertext only. */
export interface ProviderPatchPg {
  enabled?: boolean;
  name?: string;
  model?: string;
  baseUrl?: string | null;
  priority?: number;
  dailyLimit?: number | null;
  monthlyLimit?: number | null;
  notes?: string | null;
  apiKeyEncrypted?: string;
}

export async function updateProviderPg(adminId: string, id: string, patch: ProviderPatchPg, changed: string[]): Promise<void> {
  try {
    await getDb().transaction(async (tx) => {
      await requireAdminTx(tx, adminId);
      if (!UUID_RE.test(id ?? "")) throw new UsageContentError("Provider not found.", 404);
      const rows = await tx
        .update(apiProviders)
        .set({ ...patch, updatedAt: new Date() })
        .where(eq(apiProviders.id, id))
        .returning({ id: apiProviders.id });
      if (rows.length === 0) throw new UsageContentError("Provider not found.", 404);
      await logTx(tx, adminId, "api_provider_updated", "api_providers", id, { fields: changed }); // field names only
    });
  } catch (err) {
    if (pgCode(err) === "23505") throw new UsageContentError("A provider with this name already exists", 409);
    throw err;
  }
}

export async function deleteProviderPg(adminId: string, id: string): Promise<void> {
  await getDb().transaction(async (tx) => {
    await requireAdminTx(tx, adminId);
    if (!UUID_RE.test(id ?? "")) throw new UsageContentError("Provider not found.", 404);
    const rows = await tx.delete(apiProviders).where(eq(apiProviders.id, id)).returning({ id: apiProviders.id });
    if (rows.length === 0) throw new UsageContentError("Provider not found.", 404);
    await logTx(tx, adminId, "api_provider_deleted", "api_providers", id, {});
  });
}

/* ----------------------------- content studio ----------------------------- */

/** The signed-in user's projects + saved documents (+ one opened document), own rows only. */
export async function getContentStudioPg(userId: string, docId?: string) {
  const db = getDb();
  const [projectRows, docs, initial] = await Promise.all([
    db
      .select({ id: projects.id, name: projects.name })
      .from(projects)
      .where(eq(projects.userId, userId))
      .orderBy(asc(projects.name))
      .limit(50),
    db
      .select({ id: contentDocuments.id, kind: contentDocuments.kind, title: contentDocuments.title, updated_at: contentDocuments.updatedAt })
      .from(contentDocuments)
      .where(eq(contentDocuments.userId, userId))
      .orderBy(desc(contentDocuments.updatedAt))
      .limit(200),
    docId && UUID_RE.test(docId)
      ? db
          .select({ id: contentDocuments.id, kind: contentDocuments.kind, title: contentDocuments.title, body: contentDocuments.body, project_id: contentDocuments.projectId })
          .from(contentDocuments)
          .where(and(eq(contentDocuments.id, docId), eq(contentDocuments.userId, userId)))
          .limit(1)
      : Promise.resolve([]),
  ]);
  return {
    projects: projectRows,
    docs: docs.map((d) => ({ ...d, updated_at: d.updated_at.toISOString() })),
    initialDoc: initial[0] ?? null,
  };
}

/**
 * Saves one document for its owner. The per-user cap (admins exempt, role
 * re-read in PG) and the project-ownership check run in the same
 * transaction as the insert, serialised per user so concurrent saves
 * cannot slip past the cap.
 */
export async function createContentDocumentPg(userId: string, value: NewDocument): Promise<string> {
  return getDb().transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`content-documents:${userId}`}, 0))`);
    const [profile] = await tx.select({ role: profiles.role }).from(profiles).where(eq(profiles.id, userId)).limit(1);
    if (profile?.role !== "admin") {
      const [existing] = await tx.select({ n: count() }).from(contentDocuments).where(eq(contentDocuments.userId, userId));
      if ((existing?.n ?? 0) >= DOC_MAX_PER_USER) {
        throw new UsageContentError(`You can keep up to ${DOC_MAX_PER_USER} saved documents. Delete some to save more.`, 409);
      }
    }
    if (value.projectId) {
      const [p] = await tx
        .select({ id: projects.id })
        .from(projects)
        .where(and(eq(projects.id, value.projectId), eq(projects.userId, userId)))
        .limit(1);
      if (!p) throw new UsageContentError("Project not found.", 404, "project_id");
    }
    const [row] = await tx
      .insert(contentDocuments)
      .values({ userId, kind: value.kind, title: value.title, body: value.body, projectId: value.projectId })
      .returning({ id: contentDocuments.id });
    return row.id;
  });
}

/** Own document only: false = missing or someone else's (the route answers a plain 404 either way). */
export async function patchContentDocumentPg(userId: string, id: string, patch: DocumentPatch): Promise<boolean> {
  const rows = await getDb()
    .update(contentDocuments)
    .set({ ...patch, updatedAt: new Date() })
    .where(and(eq(contentDocuments.id, id), eq(contentDocuments.userId, userId)))
    .returning({ id: contentDocuments.id });
  return rows.length > 0;
}

export async function deleteContentDocumentPg(userId: string, id: string): Promise<boolean> {
  const rows = await getDb()
    .delete(contentDocuments)
    .where(and(eq(contentDocuments.id, id), eq(contentDocuments.userId, userId)))
    .returning({ id: contentDocuments.id });
  return rows.length > 0;
}

/** Project context for a draft, own project only (the pause check stays in lib/projects/suspension.ts). */
export async function getOwnedProjectContextPg(userId: string, projectId: string) {
  if (!UUID_RE.test(projectId ?? "")) return null;
  const [row] = await getDb()
    .select({ name: projects.name, canonicalUrl: projects.canonicalUrl, description: projects.description, niche: projects.niche })
    .from(projects)
    .where(and(eq(projects.id, projectId), eq(projects.userId, userId)))
    .limit(1);
  return row ?? null;
}

const CONTENT_FEATURE = "feature_ai_content";
const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000);

/** Admin Content Studio overview: counts and provider health only — never document text, never a key column. */
export async function getAdminContentStudioPg(adminId: string) {
  await assertUsageAdminPg(adminId);
  const db = getDb();
  const start = new Date();
  start.setUTCHours(0, 0, 0, 0);
  const docCount = (since?: Date) =>
    db.select({ n: count() }).from(contentDocuments).where(since ? gte(contentDocuments.createdAt, since) : undefined);
  const usageCount = (since: Date, failedOnly = false) =>
    db
      .select({ n: count() })
      .from(apiUsageLog)
      .where(and(eq(apiUsageLog.feature, CONTENT_FEATURE), gte(apiUsageLog.createdAt, since), ...(failedOnly ? [eq(apiUsageLog.ok, false)] : [])));

  const [[docsTotal], [docs7], [docs30], docRows, providerRows, [today], [week], [month], [failedMonth], callRows, errorRows] = await Promise.all([
    docCount(),
    docCount(daysAgo(7)),
    docCount(daysAgo(30)),
    db
      .select({ user_id: contentDocuments.userId, kind: contentDocuments.kind })
      .from(contentDocuments)
      .orderBy(desc(contentDocuments.createdAt))
      .limit(1000),
    db
      .select({ id: apiProviders.id, name: apiProviders.name, kind: apiProviders.kind, adapter: apiProviders.adapter, enabled: apiProviders.enabled })
      .from(apiProviders)
      .where(inArray(apiProviders.kind, ["ai", "image"]))
      .orderBy(asc(apiProviders.kind))
      .limit(200),
    usageCount(start),
    usageCount(daysAgo(7)),
    usageCount(daysAgo(30)),
    usageCount(daysAgo(30), true),
    db
      .select({ provider_name: apiUsageLog.providerName, ok: apiUsageLog.ok, input_tokens: apiUsageLog.inputTokens, output_tokens: apiUsageLog.outputTokens })
      .from(apiUsageLog)
      .where(and(eq(apiUsageLog.feature, CONTENT_FEATURE), gte(apiUsageLog.createdAt, daysAgo(30))))
      .orderBy(desc(apiUsageLog.createdAt))
      .limit(1000),
    db
      .select({ provider_name: apiUsageLog.providerName, error: apiUsageLog.error, created_at: apiUsageLog.createdAt })
      .from(apiUsageLog)
      .where(and(eq(apiUsageLog.feature, CONTENT_FEATURE), eq(apiUsageLog.ok, false)))
      .orderBy(desc(apiUsageLog.createdAt))
      .limit(10),
  ]);
  return {
    docsTotal: docsTotal?.n ?? 0,
    docs7: docs7?.n ?? 0,
    docs30: docs30?.n ?? 0,
    docRows,
    providers: providerRows,
    today: today?.n ?? 0,
    week: week?.n ?? 0,
    month: month?.n ?? 0,
    failedMonth: failedMonth?.n ?? 0,
    callRows,
    // Stored errors are sanitised on write; sanitise again so a row
    // written by older code cannot show a key-shaped token either.
    errorRows: errorRows.map((e) => ({ provider_name: e.provider_name, error: e.error ? sanitizeError(e.error) : null, created_at: e.created_at.toISOString() })),
  };
}
