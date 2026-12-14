import { and, asc, count, desc, eq, gte, ilike, inArray, isNotNull, or, sql } from "drizzle-orm";
import { getDb } from "@/lib/db/client";
import { backlinkChecks, backlinks, projects } from "@/lib/db/schema";
import { UUID_RE, iso, recheckAdminPg } from "@/lib/projects/queries";
import { backlinkFields, checkFields, toBacklinkRow, toCheckRow } from "@/lib/backlinks/service";

/**
 * Backlink page/export reads on AdminBolt PostgreSQL (Batch E2).
 *
 * No RLS stands in front of these queries: dashboard and export reads
 * are scoped by the signed-in user's id (check history only after the
 * backlink itself proved owned), and the admin overview re-checks the
 * role in PG profiles and refuses banned/suspended admins. Explicit
 * field lists, snake_case, ISO dates, bounded lists.
 */

export async function dbOwnProjectOptions(userId: string) {
  if (!UUID_RE.test(userId)) return [];
  return getDb()
    .select({ id: projects.id, name: projects.name })
    .from(projects)
    .where(eq(projects.userId, userId))
    .orderBy(asc(projects.name))
    .limit(200);
}

export async function dbOwnBacklinks(
  userId: string,
  input: { status: string; projectFilter: string; q: string; page: number; pageSize: number }
) {
  const empty = { rows: [], total: 0, statusCounts: [] as { status: string; is_follow: boolean | null; value: number }[], projects: [] as { id: string; name: string }[] };
  if (!UUID_RE.test(userId)) return empty;
  const db = getDb();
  const page = Math.min(100_000, Math.max(1, Math.floor(input.page) || 1));
  const conditions = [
    eq(backlinks.userId, userId),
    input.status ? eq(backlinks.status, input.status) : undefined,
    UUID_RE.test(input.projectFilter) ? eq(backlinks.projectId, input.projectFilter) : undefined,
    // q arrives with LIKE wildcards/punctuation already stripped by the page.
    input.q ? or(ilike(backlinks.sourceUrl, `%${input.q}%`), ilike(backlinks.targetUrl, `%${input.q}%`)) : undefined,
  ];
  const where = and(...conditions);
  const [rows, total, statusCounts, projectRows] = await Promise.all([
    db
      .select({
        id: backlinks.id,
        project_id: backlinks.projectId,
        source_url: backlinks.sourceUrl,
        target_url: backlinks.targetUrl,
        status: backlinks.status,
        reason: backlinks.reason,
        rel: backlinks.rel,
        is_follow: backlinks.isFollow,
        page_robots: backlinks.pageRobots,
        found_anchor: backlinks.foundAnchor,
        lastCheckedAt: backlinks.lastCheckedAt,
        consecutive_failures: backlinks.consecutiveFailures,
        monitoring: backlinks.monitoring,
      })
      .from(backlinks)
      .where(where)
      .orderBy(desc(backlinks.createdAt))
      .limit(input.pageSize)
      .offset((page - 1) * input.pageSize),
    db.select({ value: count() }).from(backlinks).where(where),
    db
      .select({ status: backlinks.status, is_follow: backlinks.isFollow, value: count() })
      .from(backlinks)
      .where(eq(backlinks.userId, userId))
      .groupBy(backlinks.status, backlinks.isFollow),
    dbOwnProjectOptions(userId),
  ]);
  return {
    rows: rows.map(({ lastCheckedAt, ...r }) => ({ ...r, last_checked_at: iso(lastCheckedAt) })),
    total: total[0]?.value ?? 0,
    statusCounts,
    projects: projectRows,
  };
}

/** The owner's workspace only: another user's id (admin included) is null. */
export async function dbOwnBacklink(userId: string, id: string) {
  if (!UUID_RE.test(userId) || !UUID_RE.test(id)) return null;
  const db = getDb();
  const [row] = await db
    .select(backlinkFields)
    .from(backlinks)
    .where(and(eq(backlinks.id, id), eq(backlinks.userId, userId)))
    .limit(1);
  if (!row) return null;
  const [checks, projectRows] = await Promise.all([
    db
      .select(checkFields)
      .from(backlinkChecks)
      .where(eq(backlinkChecks.backlinkId, id))
      .orderBy(desc(backlinkChecks.checkedAt))
      .limit(30),
    dbOwnProjectOptions(userId),
  ]);
  return { backlink: toBacklinkRow(row), checks: checks.map(toCheckRow), projects: projectRows };
}

/** CSV export rows for the caller only, same bounds and order as before. */
export async function dbOwnBacklinkExport(userId: string, input: { project: string; status: string; statuses: string[] }) {
  if (!UUID_RE.test(userId)) return { rows: [], projects: [] as { id: string; name: string }[] };
  const db = getDb();
  const where = and(
    eq(backlinks.userId, userId),
    UUID_RE.test(input.project) ? eq(backlinks.projectId, input.project) : undefined,
    input.statuses.includes(input.status) ? eq(backlinks.status, input.status) : undefined
  );
  const [rows, projectRows] = await Promise.all([
    db
      .select({
        source_url: backlinks.sourceUrl,
        target_url: backlinks.targetUrl,
        status: backlinks.status,
        reason: backlinks.reason,
        rel: backlinks.rel,
        is_follow: backlinks.isFollow,
        anchor_text: backlinks.anchorText,
        found_anchor: backlinks.foundAnchor,
        project_id: backlinks.projectId,
        lastCheckedAt: backlinks.lastCheckedAt,
        firstFoundAt: backlinks.firstFoundAt,
        lastFoundAt: backlinks.lastFoundAt,
        consecutive_failures: backlinks.consecutiveFailures,
      })
      .from(backlinks)
      .where(where)
      .orderBy(desc(backlinks.createdAt))
      .limit(5000),
    db.select({ id: projects.id, name: projects.name }).from(projects).where(eq(projects.userId, userId)).limit(1000),
  ]);
  return {
    rows: rows.map(({ lastCheckedAt, firstFoundAt, lastFoundAt, ...r }) => ({
      ...r,
      last_checked_at: iso(lastCheckedAt),
      first_found_at: iso(firstFoundAt),
      last_found_at: iso(lastFoundAt),
    })),
    projects: projectRows,
  };
}

const PROBLEM = ["not_found", "unavailable", "check_failed", "needs_review"];

/** Admin overview, or null when the PG admin re-check fails. */
export async function dbAdminBacklinks(adminId: string, statusOrder: readonly string[]) {
  if (!(await recheckAdminPg(adminId))) return null;
  const db = getDb();
  const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000);
  const [total, monitoringOff, week, checks24, failed24, lastChecked, problems, grouped] = await Promise.all([
    db.select({ value: count() }).from(backlinks),
    db.select({ value: count() }).from(backlinks).where(eq(backlinks.monitoring, false)),
    db.select({ value: count() }).from(backlinks).where(gte(backlinks.createdAt, daysAgo(7))),
    db.select({ value: count() }).from(backlinkChecks).where(gte(backlinkChecks.checkedAt, daysAgo(1))),
    db
      .select({ value: count() })
      .from(backlinkChecks)
      .where(and(gte(backlinkChecks.checkedAt, daysAgo(1)), eq(backlinkChecks.status, "check_failed"))),
    db
      .select({ lastCheckedAt: backlinks.lastCheckedAt })
      .from(backlinks)
      .where(isNotNull(backlinks.lastCheckedAt))
      .orderBy(desc(backlinks.lastCheckedAt))
      .limit(1),
    db
      .select({
        id: backlinks.id,
        user_id: backlinks.userId,
        source_domain: backlinks.sourceDomain,
        target_url: backlinks.targetUrl,
        status: backlinks.status,
        reason: backlinks.reason,
        lastCheckedAt: backlinks.lastCheckedAt,
        lastStatusChangeAt: backlinks.lastStatusChangeAt,
      })
      .from(backlinks)
      .where(inArray(backlinks.status, PROBLEM))
      .orderBy(sql`${backlinks.lastStatusChangeAt} desc nulls last`)
      .limit(25),
    db.select({ status: backlinks.status, value: count() }).from(backlinks).groupBy(backlinks.status),
  ]);
  const byStatus = new Map(grouped.map((r) => [r.status, r.value]));
  return {
    total: total[0]?.value ?? 0,
    monitoringOff: monitoringOff[0]?.value ?? 0,
    week: week[0]?.value ?? 0,
    checks24: checks24[0]?.value ?? 0,
    failed24: failed24[0]?.value ?? 0,
    lastAt: iso(lastChecked[0]?.lastCheckedAt ?? null),
    problems: problems.map(({ lastCheckedAt, lastStatusChangeAt, ...r }) => ({
      ...r,
      last_checked_at: iso(lastCheckedAt),
      last_status_change_at: iso(lastStatusChangeAt),
    })) as Record<string, unknown>[],
    statusCounts: statusOrder.map((s) => byStatus.get(s) ?? 0),
  };
}
