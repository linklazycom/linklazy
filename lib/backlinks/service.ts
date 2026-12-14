import { and, count, desc, eq, inArray, sql } from "drizzle-orm";
import { getDb } from "@/lib/db/client";
import { backlinkChecks, backlinks, projects } from "@/lib/db/schema";
import { PROJECT_PAUSED_MESSAGE, isProjectSuspended } from "@/lib/projects/suspension";
import { checkRateLimit } from "@/lib/rate-limit";
import { chargeUsage, refundUsage } from "@/lib/usage/charge";
import { decideCharge } from "@/lib/usage/pricing";
import { getUsagePricing } from "@/lib/usage/server";
import { getLinkLimits, ownHosts } from "@/lib/links/server";
import type { ServiceResult, UserCtx } from "@/lib/links/service";
import { cleanLine } from "@/lib/projects/rules";
import { checkBacklink, type CheckOutcome } from "@/lib/backlinks/check";
import { hostBelongsToDomain } from "@/lib/backlinks/match";
import { ANCHOR_INPUT_MAX, IMPORT_MAX_ROWS, NOTE_INPUT_MAX, validateBacklinkFields, type BacklinkImportRow } from "@/lib/backlinks/rules";

/**
 * Add / update / delete / check for tracked backlinks (Batch 13).
 * Batch E2: AdminBolt PostgreSQL, AFTER the caller proved who the user
 * is. No RLS stands in front of these queries, so existing rows are
 * always scoped by user_id (the attached project must be the caller's
 * own too), the per-user cap is counted under an advisory lock, and a
 * CSV import runs in one transaction with a savepoint per row -- one
 * duplicate still reports per line without losing the rest. Page
 * fetches stay in lib/backlinks/check.ts (safe-fetch SSRF rules
 * untouched). Raw DB errors never reach the caller.
 */
export const BACKLINK_COLUMNS =
  "id, user_id, project_id, source_url, source_domain, target_url, anchor_text, note, origin, status, reason, rel, is_follow, found_href, found_anchor, page_robots, match_count, monitoring, consecutive_failures, first_found_at, last_found_at, last_checked_at, last_status_change_at, created_at, updated_at";

export const CHECK_COLUMNS = "id, backlink_id, checked_at, trigger, status, reason, http_status, final_url, rel, is_follow, found_href, found_anchor, page_robots, match_count, duration_ms, evidence";

/** Newest check rows kept per backlink. */
export const HISTORY_KEEP = 30;
/** A backlink cannot be re-checked more often than this (manual or scheduled). */
export const MIN_RECHECK_SECONDS = 30;

const fail = (status: number, error: string, field?: string): { ok: false; status: number; error: string; field?: string } => ({ ok: false, status, error, field });

export type BacklinkRow = {
  id: string;
  user_id: string;
  project_id: string | null;
  source_url: string;
  source_domain: string;
  target_url: string;
  anchor_text: string | null;
  note: string | null;
  origin: string;
  status: string;
  reason: string | null;
  rel: string | null;
  is_follow: boolean | null;
  found_href: string | null;
  found_anchor: string | null;
  page_robots: string | null;
  match_count: number;
  monitoring: boolean;
  consecutive_failures: number;
  first_found_at: string | null;
  last_found_at: string | null;
  last_checked_at: string | null;
  last_status_change_at: string | null;
  created_at: string;
  updated_at: string;
} & Record<string, unknown>;

export type CheckRow = {
  id: string;
  backlink_id: string;
  checked_at: string;
  trigger: string;
  status: string;
  reason: string | null;
  http_status: number | null;
  final_url: string | null;
  rel: string | null;
  is_follow: boolean | null;
  found_href: string | null;
  found_anchor: string | null;
  page_robots: string | null;
  match_count: number;
  duration_ms: number | null;
  evidence: string | null;
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
type Db = ReturnType<typeof getDb>;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type Executor = Db | Tx;
const iso = (v: Date | null) => v?.toISOString() ?? null;
function pgCode(err: unknown): string | undefined {
  const e = err as { code?: string; cause?: { code?: string } } | null;
  return e?.cause?.code ?? e?.code;
}

const backlinkFields = {
  id: backlinks.id, userId: backlinks.userId, projectId: backlinks.projectId,
  sourceUrl: backlinks.sourceUrl, sourceDomain: backlinks.sourceDomain, targetUrl: backlinks.targetUrl,
  anchorText: backlinks.anchorText, note: backlinks.note, origin: backlinks.origin, status: backlinks.status,
  reason: backlinks.reason, rel: backlinks.rel, isFollow: backlinks.isFollow, foundHref: backlinks.foundHref,
  foundAnchor: backlinks.foundAnchor, pageRobots: backlinks.pageRobots, matchCount: backlinks.matchCount,
  monitoring: backlinks.monitoring, consecutiveFailures: backlinks.consecutiveFailures,
  firstFoundAt: backlinks.firstFoundAt, lastFoundAt: backlinks.lastFoundAt, lastCheckedAt: backlinks.lastCheckedAt,
  lastStatusChangeAt: backlinks.lastStatusChangeAt, createdAt: backlinks.createdAt, updatedAt: backlinks.updatedAt,
};
type BacklinkFields = typeof backlinks.$inferSelect;

/** Snake_case row exactly as the API always returned it (ISO dates, no lost_notified_at). */
export function toBacklinkRow(r: Omit<BacklinkFields, "lostNotifiedAt">): BacklinkRow {
  return {
    id: r.id, user_id: r.userId, project_id: r.projectId, source_url: r.sourceUrl,
    source_domain: r.sourceDomain, target_url: r.targetUrl, anchor_text: r.anchorText, note: r.note,
    origin: r.origin, status: r.status, reason: r.reason, rel: r.rel, is_follow: r.isFollow,
    found_href: r.foundHref, found_anchor: r.foundAnchor, page_robots: r.pageRobots,
    match_count: r.matchCount, monitoring: r.monitoring, consecutive_failures: r.consecutiveFailures,
    first_found_at: iso(r.firstFoundAt), last_found_at: iso(r.lastFoundAt),
    last_checked_at: iso(r.lastCheckedAt), last_status_change_at: iso(r.lastStatusChangeAt),
    created_at: r.createdAt.toISOString(), updated_at: r.updatedAt.toISOString(),
  };
}
export { backlinkFields };

const checkFields = {
  id: backlinkChecks.id, backlinkId: backlinkChecks.backlinkId, checkedAt: backlinkChecks.checkedAt,
  trigger: backlinkChecks.trigger, status: backlinkChecks.status, reason: backlinkChecks.reason,
  httpStatus: backlinkChecks.httpStatus, finalUrl: backlinkChecks.finalUrl, rel: backlinkChecks.rel,
  isFollow: backlinkChecks.isFollow, foundHref: backlinkChecks.foundHref, foundAnchor: backlinkChecks.foundAnchor,
  pageRobots: backlinkChecks.pageRobots, matchCount: backlinkChecks.matchCount,
  durationMs: backlinkChecks.durationMs, evidence: backlinkChecks.evidence,
};
export { checkFields };
export function toCheckRow(r: typeof backlinkChecks.$inferSelect): CheckRow {
  return {
    id: r.id, backlink_id: r.backlinkId, checked_at: r.checkedAt.toISOString(), trigger: r.trigger,
    status: r.status, reason: r.reason, http_status: r.httpStatus, final_url: r.finalUrl, rel: r.rel,
    is_follow: r.isFollow, found_href: r.foundHref, found_anchor: r.foundAnchor, page_robots: r.pageRobots,
    match_count: r.matchCount, duration_ms: r.durationMs, evidence: r.evidence,
  };
}

async function loadOwnedProject(userId: string, projectId: string | null | undefined): Promise<{ ok: true; project: { id: string; domain: string } | null } | { ok: false; status: number; error: string; field: string }> {
  if (projectId === null || projectId === undefined || projectId === "") return { ok: true, project: null };
  if (!UUID_RE.test(projectId) || !UUID_RE.test(userId)) return { ok: false, status: 400, error: "Choose one of your projects.", field: "project_id" };
  const [row] = await getDb()
    .select({ id: projects.id, domain: projects.domain })
    .from(projects)
    .where(and(eq(projects.id, projectId), eq(projects.userId, userId)))
    .limit(1);
  if (!row) return { ok: false, status: 400, error: "Choose one of your projects.", field: "project_id" };
  if (await isProjectSuspended(projectId)) return { ok: false, status: 403, error: PROJECT_PAUSED_MESSAGE, field: "project_id" };
  return { ok: true, project: row };
}

function targetFitsProject(targetUrl: string, project: { domain: string } | null): boolean {
  if (!project) return true;
  try {
    return hostBelongsToDomain(new URL(targetUrl).hostname, project.domain);
  } catch {
    return false;
  }
}

/** Remaining capacity inside the caller's transaction (advisory lock already held for non-admins). */
async function capacity(db: Executor, ctx: UserCtx, max: number | null): Promise<{ ok: true; remaining: number } | { ok: false; status: number; error: string }> {
  if (ctx.isAdmin || max === null) return { ok: true, remaining: Number.POSITIVE_INFINITY };
  if (max === 0) return { ok: false, status: 403, error: "Backlink monitoring is not available right now." };
  const [{ value }] = await db.select({ value: count() }).from(backlinks).where(eq(backlinks.userId, ctx.userId));
  const remaining = max - value;
  if (remaining <= 0) return { ok: false, status: 403, error: `You can track up to ${max} backlinks. Delete one to add another.` };
  return { ok: true, remaining };
}

async function lockUser(tx: Tx, ctx: UserCtx) {
  if (!ctx.isAdmin) await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`backlinks:${ctx.userId}`}, 0))`);
}

interface AddInput {
  source_url?: unknown;
  target_url?: unknown;
  anchor_text?: unknown;
  note?: unknown;
  project_id?: string | null;
}

/** Validation answers as a result; DB errors throw so a savepoint can roll back. */
async function insertBacklink(db: Executor, userId: string, input: AddInput, project: { id: string; domain: string } | null, origin: "manual" | "csv"): Promise<ServiceResult<Record<string, unknown>>> {
  const v = validateBacklinkFields(input, ownHosts());
  if (!v.ok) return fail(400, v.message, v.field);
  if (!targetFitsProject(v.value.target.url, project)) {
    return fail(400, `The target page must be on ${project?.domain} (the website of the project you chose).`, "target_url");
  }
  const [row] = await db
    .insert(backlinks)
    .values({
      userId,
      projectId: project?.id ?? null,
      sourceUrl: v.value.source.url,
      sourceDomain: v.value.source.domain,
      targetUrl: v.value.target.url,
      anchorText: v.value.anchor,
      note: v.value.note,
      origin,
    })
    .returning(backlinkFields);
  return { ok: true, data: toBacklinkRow(row) };
}

const insertFailure = (err: unknown) =>
  pgCode(err) === "23505"
    ? fail(409, "You are already tracking this link.", "source_url")
    : fail(500, "Could not add the backlink. Please try again.");

export async function addBacklink(ctx: UserCtx, input: AddInput): Promise<ServiceResult<Record<string, unknown>>> {
  if (!UUID_RE.test(ctx.userId)) return fail(401, "Not authenticated");
  const proj = await loadOwnedProject(ctx.userId, input.project_id);
  if (!proj.ok) return fail(proj.status, proj.error, proj.field);
  const max = ctx.isAdmin ? null : (await getLinkLimits()).backlink_max_per_user;
  try {
    return await getDb().transaction(async (tx) => {
      await lockUser(tx, ctx);
      const cap = await capacity(tx, ctx, max);
      if (!cap.ok) return fail(cap.status, cap.error);
      return insertBacklink(tx, ctx.userId, input, proj.project, "manual");
    });
  } catch (err) {
    return insertFailure(err);
  }
}

export type ImportResult = { line: number; ok: boolean; error?: string };

export async function importBacklinks(ctx: UserCtx, rows: BacklinkImportRow[], projectId: string | null): Promise<ServiceResult<ImportResult[]>> {
  if (!UUID_RE.test(ctx.userId)) return fail(401, "Not authenticated");
  // The route's CSV parser already caps this; never trust a caller to.
  const bounded = rows.slice(0, IMPORT_MAX_ROWS);
  const proj = await loadOwnedProject(ctx.userId, projectId);
  if (!proj.ok) return fail(proj.status, proj.error, proj.field);
  const max = ctx.isAdmin ? null : (await getLinkLimits()).backlink_max_per_user;

  try {
    return await getDb().transaction(async (tx) => {
      await lockUser(tx, ctx);
      const cap = await capacity(tx, ctx, max);
      if (!cap.ok) return fail(cap.status, cap.error);
      let remaining = cap.remaining;
      const results: ImportResult[] = [];
      for (const row of bounded) {
        if (remaining <= 0) {
          results.push({ line: row.line, ok: false, error: "Your backlink limit was reached." });
          continue;
        }
        let r: ServiceResult<Record<string, unknown>>;
        try {
          // Nested transaction = savepoint: a duplicate rolls back only this line.
          r = await tx.transaction(async (sp) => insertBacklink(sp, ctx.userId, row, proj.project, "csv"));
        } catch (err) {
          r = insertFailure(err);
        }
        if (r.ok) {
          remaining--;
          results.push({ line: row.line, ok: true });
        } else {
          results.push({ line: row.line, ok: false, error: r.error });
        }
      }
      return { ok: true as const, data: results };
    });
  } catch {
    return fail(500, "Could not import the backlinks. Please try again.");
  }
}

export async function loadOwnedBacklink(userId: string, id: string): Promise<BacklinkRow | null> {
  if (!UUID_RE.test(userId) || !UUID_RE.test(id)) return null;
  const [row] = await getDb()
    .select(backlinkFields)
    .from(backlinks)
    .where(and(eq(backlinks.id, id), eq(backlinks.userId, userId)))
    .limit(1);
  return row ? toBacklinkRow(row) : null;
}

export async function updateBacklink(
  ctx: UserCtx,
  id: string,
  input: { project_id?: string | null; anchor_text?: unknown; note?: unknown; monitoring?: boolean }
): Promise<ServiceResult<Record<string, unknown>>> {
  const row = await loadOwnedBacklink(ctx.userId, id);
  if (!row) return fail(404, "Backlink not found."); // same answer for "missing" and "someone else's"

  const patch: Partial<typeof backlinks.$inferInsert> = {};
  if (input.project_id !== undefined) {
    const proj = await loadOwnedProject(ctx.userId, input.project_id);
    if (!proj.ok) return fail(proj.status, proj.error, proj.field);
    if (!targetFitsProject(row.target_url, proj.project)) {
      return fail(400, `This backlink's target page is not on ${proj.project?.domain}, so it cannot belong to that project.`, "project_id");
    }
    patch.projectId = proj.project?.id ?? null;
  }
  if (input.anchor_text !== undefined) patch.anchorText = cleanLine(input.anchor_text, ANCHOR_INPUT_MAX);
  if (input.note !== undefined) patch.note = cleanLine(input.note, NOTE_INPUT_MAX);
  if (typeof input.monitoring === "boolean") patch.monitoring = input.monitoring;

  try {
    const [updated] = await getDb()
      .update(backlinks)
      .set({ ...patch, updatedAt: new Date() })
      .where(and(eq(backlinks.id, id), eq(backlinks.userId, ctx.userId)))
      .returning(backlinkFields);
    if (!updated) return fail(404, "Backlink not found.");
    return { ok: true, data: toBacklinkRow(updated) };
  } catch {
    return fail(500, "Could not save changes. Please try again.");
  }
}

export async function deleteBacklink(ctx: UserCtx, id: string): Promise<ServiceResult<null>> {
  if (!UUID_RE.test(ctx.userId) || !UUID_RE.test(id)) return fail(404, "Backlink not found.");
  try {
    const rows = await getDb()
      .delete(backlinks)
      .where(and(eq(backlinks.id, id), eq(backlinks.userId, ctx.userId)))
      .returning({ id: backlinks.id });
    if (rows.length === 0) return fail(404, "Backlink not found.");
    return { ok: true, data: null };
  } catch {
    return fail(500, "Could not delete the backlink.");
  }
}

/** Writes one check result: history row, then the backlink's current state. Failures to store history never lose the state update. */
export async function applyCheck(row: BacklinkRow, o: CheckOutcome, trigger: "manual" | "scheduled"): Promise<{ backlink: Record<string, unknown> | null; check: Record<string, unknown> | null }> {
  const db = getDb();
  const now = new Date();

  let check: Record<string, unknown> | null = null;
  try {
    const [inserted] = await db
      .insert(backlinkChecks)
      .values({
        backlinkId: row.id,
        checkedAt: now,
        trigger,
        status: o.status,
        reason: o.reason,
        httpStatus: o.httpStatus,
        finalUrl: o.finalUrl,
        rel: o.rel,
        isFollow: o.isFollow,
        foundHref: o.foundHref,
        foundAnchor: o.foundAnchor?.slice(0, 300) ?? null,
        pageRobots: o.pageRobots,
        matchCount: o.matchCount,
        durationMs: o.durationMs,
        evidence: o.evidence?.slice(0, 600) ?? null,
      })
      .returning(checkFields);
    check = toCheckRow(inserted);
  } catch {
    /* history is best-effort, exactly as before */
  }

  // Temporary problems (source down, blocked, our own error) keep the last known link details.
  const keepLastSeen = o.status === "unavailable" || o.status === "check_failed";
  const patch: Partial<typeof backlinks.$inferInsert> = {
    status: o.status,
    reason: o.reason,
    lastCheckedAt: now,
    updatedAt: now,
    consecutiveFailures: o.status === "active" ? 0 : (row.consecutive_failures ?? 0) + 1,
  };
  if (!keepLastSeen) {
    Object.assign(patch, { rel: o.rel, isFollow: o.isFollow, foundHref: o.foundHref, foundAnchor: o.foundAnchor?.slice(0, 300) ?? null, pageRobots: o.pageRobots, matchCount: o.matchCount });
  }
  if (o.status === "active") {
    patch.firstFoundAt = row.first_found_at ? new Date(row.first_found_at) : now;
    patch.lastFoundAt = now;
  }
  if (row.status !== o.status) patch.lastStatusChangeAt = now;

  let backlink: Record<string, unknown> | null = null;
  try {
    const [updated] = await db
      .update(backlinks)
      .set(patch)
      .where(and(eq(backlinks.id, row.id), eq(backlinks.userId, row.user_id)))
      .returning(backlinkFields);
    backlink = updated ? toBacklinkRow(updated) : null;
  } catch {
    backlink = null;
  }

  // Keep only the newest HISTORY_KEEP rows.
  try {
    const old = await db
      .select({ id: backlinkChecks.id })
      .from(backlinkChecks)
      .where(eq(backlinkChecks.backlinkId, row.id))
      .orderBy(desc(backlinkChecks.checkedAt))
      .limit(200)
      .offset(HISTORY_KEEP);
    if (old.length > 0) {
      await db.delete(backlinkChecks).where(and(eq(backlinkChecks.backlinkId, row.id), inArray(backlinkChecks.id, old.map((r) => r.id))));
    }
  } catch {
    /* pruning can wait for the next check */
  }
  return { backlink, check };
}

/** Runs the checker for one backlink and stores the result. */
export async function runAndStoreCheck(row: BacklinkRow, trigger: "manual" | "scheduled") {
  const outcome = await checkBacklink({ sourceUrl: row.source_url, targetUrl: row.target_url, expectedAnchor: row.anchor_text });
  const stored = await applyCheck(row, outcome, trigger);
  return { outcome, ...stored };
}

export type CheckNowResult =
  | { ok: true; data: { backlink: Record<string, unknown> | null; check: Record<string, unknown> | null; charged: number } }
  | { ok: false; status: number; error: string; price?: number; needsPayment?: boolean };

export interface CheckNowOptions {
  /** Price the user agreed to pay for a check beyond the free hourly allowance (Batch 14). */
  confirmPrice?: number | null;
  requestId?: string | null;
}

/**
 * Manual "Check now": ownership, per-backlink cool-down and the per-user hourly allowance.
 * Past the free allowance: refused (429) unless an admin enabled charging for extra checks, in which case the
 * user must confirm the price shown and the check is paid from the wallet (refunded if the check fails on OUR side).
 */
export async function checkNow(ctx: UserCtx, id: string, opts: CheckNowOptions = {}): Promise<CheckNowResult> {
  const row = await loadOwnedBacklink(ctx.userId, id);
  if (!row) return fail(404, "Backlink not found.");
  if (row.last_checked_at && Date.now() - Date.parse(row.last_checked_at) < MIN_RECHECK_SECONDS * 1000) {
    return fail(429, "This link was just checked. Please wait a moment.");
  }

  let chargeId: string | null = null;
  let charged = 0;
  if (!ctx.isAdmin) {
    const limits = await getLinkLimits();
    const { allowed } = await checkRateLimit("backlink_check", ctx.userId, { max: limits.backlink_checks_per_hour, windowMinutes: 60 });
    if (!allowed) {
      const decision = decideCharge(await getUsagePricing(), "backlink_extra_check");
      if (!decision.charge) return fail(429, "You've checked a lot of links this hour. Please try again later.");
      if (opts.confirmPrice === undefined || opts.confirmPrice === null || opts.confirmPrice < decision.price) {
        return { ok: false, status: 402, needsPayment: true, price: decision.price, error: `You've used your free checks for this hour. An extra check costs ৳${decision.price}, taken from your wallet.` };
      }
      const charge = await chargeUsage(ctx, "backlink_extra_check", { requestId: opts.requestId, expectedPrice: opts.confirmPrice });
      if (!charge.ok) return { ok: false, status: charge.status, error: charge.error, price: charge.price };
      chargeId = charge.chargeId;
      charged = charge.amount;
    }
  }

  const r = await runAndStoreCheck(row, "manual");
  // "Check failed" means the problem is on our side: give the money back. (An unreachable source page still counts as a delivered check.)
  if (chargeId && r.outcome.status === "check_failed") {
    await refundUsage(chargeId, "check failed on our side");
    charged = 0;
  }
  return { ok: true, data: { backlink: r.backlink, check: r.check, charged } };
}
