import { and, asc, count, desc, eq, gte, inArray, ne, sql, type SQL } from "drizzle-orm";
import { getDb } from "@/lib/db/client";
import {
  apiProviders,
  apiUsageLog,
  opportunities,
  opportunityRuns,
  projects,
} from "@/lib/db/schema";
import { dbPeopleByIds, recheckAdminPg } from "@/lib/projects/queries";
import { OPP_PER_PAGE, OPP_TYPES, type OppFilters, type OppPatch, type OppStatus } from "@/lib/opportunities/rules";

/**
 * Opportunity Finder reads/writes on AdminBolt PostgreSQL (Batch E4b).
 *
 * No RLS stands in front of these queries, so the old policies are
 * explicit: every dashboard/export/write query is scoped by the
 * signed-in user's id (another user's ids simply match nothing), and
 * the admin overview re-checks the role in PG profiles and refuses
 * banned/suspended admins. Provider rows are an explicit allowlist —
 * the encrypted API key, base URL, model and notes are never selected,
 * so no provider secret can reach a page. Usage counts are aggregates
 * for this feature only. Payloads keep the snake_case shape the pages
 * already consumed, dates as ISO strings, and every list is bounded.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function filterWhere(userId: string, f: OppFilters): SQL {
  const parts: SQL[] = [eq(opportunities.userId, userId), gte(opportunities.score, f.minScore)];
  if (f.project) parts.push(eq(opportunities.projectId, f.project));
  if (f.type) parts.push(eq(opportunities.oppType, f.type));
  if (f.status === null) parts.push(ne(opportunities.status, "ignored"));
  else if (f.status !== "all") parts.push(eq(opportunities.status, f.status));
  return and(...parts)!;
}

function filterOrder(f: OppFilters) {
  return f.sort === "newest"
    ? [desc(opportunities.foundAt)]
    : f.sort === "domain"
      ? [asc(opportunities.domain)]
      : [desc(opportunities.score), desc(opportunities.foundAt)];
}

async function ownProjectNames(userId: string, limit: number) {
  return getDb()
    .select({ id: projects.id, name: projects.name })
    .from(projects)
    .where(eq(projects.userId, userId))
    .orderBy(asc(projects.name))
    .limit(limit);
}

/** Dashboard list: own projects, whether a search provider is on, one page of own opportunities. */
export async function dbOpportunitiesPage(userId: string, f: OppFilters) {
  if (!UUID_RE.test(userId)) return { projects: [], providerCount: 0, rows: [], total: 0 };
  const db = getDb();
  const where = filterWhere(userId, f);
  const [projectRows, [providerRow], rows, [totalRow]] = await Promise.all([
    ownProjectNames(userId, 50),
    db
      .select({ n: count() })
      .from(apiProviders)
      .where(and(eq(apiProviders.kind, "search"), eq(apiProviders.enabled, true))),
    db
      .select({
        id: opportunities.id,
        projectId: opportunities.projectId,
        oppType: opportunities.oppType,
        url: opportunities.url,
        domain: opportunities.domain,
        title: opportunities.title,
        snippet: opportunities.snippet,
        query: opportunities.query,
        score: opportunities.score,
        confidence: opportunities.confidence,
        breakdown: opportunities.breakdown,
        status: opportunities.status,
        note: opportunities.note,
        foundAt: opportunities.foundAt,
      })
      .from(opportunities)
      .where(where)
      .orderBy(...filterOrder(f))
      .limit(OPP_PER_PAGE)
      .offset((f.page - 1) * OPP_PER_PAGE),
    db.select({ n: count() }).from(opportunities).where(where),
  ]);
  return {
    projects: projectRows,
    providerCount: Number(providerRow?.n ?? 0),
    rows: rows.map((r) => ({
      id: r.id,
      project_id: r.projectId,
      opp_type: r.oppType,
      url: r.url,
      domain: r.domain,
      title: r.title,
      snippet: r.snippet,
      query: r.query,
      score: r.score,
      confidence: r.confidence,
      breakdown: r.breakdown,
      status: r.status,
      note: r.note,
      found_at: r.foundAt.toISOString(),
    })),
    total: Number(totalRow?.n ?? 0),
  };
}

/** CSV export rows (same filters, own rows only, capped at 5,000 as before). */
export async function dbOpportunitiesExport(userId: string, f: OppFilters) {
  if (!UUID_RE.test(userId)) return { rows: [], projects: [] };
  const [rows, projectRows] = await Promise.all([
    getDb()
      .select({
        projectId: opportunities.projectId,
        oppType: opportunities.oppType,
        score: opportunities.score,
        confidence: opportunities.confidence,
        status: opportunities.status,
        domain: opportunities.domain,
        url: opportunities.url,
        title: opportunities.title,
        note: opportunities.note,
        foundAt: opportunities.foundAt,
      })
      .from(opportunities)
      .where(filterWhere(userId, f))
      .orderBy(...filterOrder(f))
      .limit(5000),
    ownProjectNames(userId, 1000),
  ]);
  return {
    rows: rows.map((r) => ({
      project_id: r.projectId,
      opp_type: r.oppType,
      score: r.score,
      confidence: r.confidence,
      status: r.status,
      domain: r.domain,
      url: r.url,
      title: r.title,
      note: r.note,
      found_at: r.foundAt.toISOString(),
    })),
    projects: projectRows,
  };
}

/** Status/note of one own opportunity; false when it is not the caller's. */
export async function patchOwnOpportunityPg(userId: string, id: string, value: OppPatch): Promise<boolean> {
  if (!UUID_RE.test(userId) || !UUID_RE.test(id)) return false;
  const rows = await getDb()
    .update(opportunities)
    .set({
      updatedAt: new Date(),
      ...(value.status !== undefined ? { status: value.status } : {}),
      ...(value.note !== undefined ? { note: value.note } : {}),
    })
    .where(and(eq(opportunities.id, id), eq(opportunities.userId, userId)))
    .returning({ id: opportunities.id });
  return rows.length > 0;
}

export async function deleteOwnOpportunityPg(userId: string, id: string): Promise<boolean> {
  if (!UUID_RE.test(userId) || !UUID_RE.test(id)) return false;
  const rows = await getDb()
    .delete(opportunities)
    .where(and(eq(opportunities.id, id), eq(opportunities.userId, userId)))
    .returning({ id: opportunities.id });
  return rows.length > 0;
}

/** Bulk status on own rows only; other users' ids match nothing. */
export async function bulkOwnOpportunitiesPg(userId: string, ids: string[], status: OppStatus): Promise<number> {
  const clean = [...new Set(ids.filter((id) => UUID_RE.test(id)))].slice(0, 100);
  if (!UUID_RE.test(userId) || !clean.length) return 0;
  const rows = await getDb()
    .update(opportunities)
    .set({ status, updatedAt: new Date() })
    .where(and(inArray(opportunities.id, clean), eq(opportunities.userId, userId)))
    .returning({ id: opportunities.id });
  return rows.length;
}

/**
 * Admin overview, or null when the PG admin re-check fails. `feature` is
 * the fixed usage-log name from lib/opportunities/server.ts, passed in
 * so this module does not import the search/provider stack.
 */
export async function dbAdminOpportunities(adminId: string, feature: string) {
  if (!(await recheckAdminPg(adminId))) return null;
  const db = getDb();
  const since30 = new Date(Date.now() - 30 * 86_400_000);
  const startOfDay = new Date();
  startOfDay.setUTCHours(0, 0, 0, 0);
  const startOfMonth = new Date(Date.UTC(startOfDay.getUTCFullYear(), startOfDay.getUTCMonth(), 1));

  const [providerRows, runRows, [totalRow], myProjects, typeRows] = await Promise.all([
    db
      .select({
        id: apiProviders.id,
        name: apiProviders.name,
        adapter: apiProviders.adapter,
        enabled: apiProviders.enabled,
        priority: apiProviders.priority,
        dailyLimit: apiProviders.dailyLimit,
        monthlyLimit: apiProviders.monthlyLimit,
      })
      .from(apiProviders)
      .where(eq(apiProviders.kind, "search"))
      .orderBy(asc(apiProviders.priority))
      .limit(100),
    db
      .select({
        id: opportunityRuns.id,
        userId: opportunityRuns.userId,
        projectId: opportunityRuns.projectId,
        types: opportunityRuns.types,
        queries: opportunityRuns.queries,
        hits: opportunityRuns.hits,
        added: opportunityRuns.added,
        updated: opportunityRuns.updated,
        fromCache: opportunityRuns.fromCache,
        ok: opportunityRuns.ok,
        error: opportunityRuns.error,
        createdAt: opportunityRuns.createdAt,
      })
      .from(opportunityRuns)
      .where(gte(opportunityRuns.createdAt, since30))
      .orderBy(desc(opportunityRuns.createdAt))
      .limit(1000),
    db.select({ n: count() }).from(opportunities),
    ownProjectNames(adminId, 50),
    db
      .select({ oppType: opportunities.oppType, n: count() })
      .from(opportunities)
      .groupBy(opportunities.oppType),
  ]);

  // Provider use today / this month (this feature only), one aggregate.
  const providerIds = providerRows.map((p) => p.id);
  const usageRows = providerIds.length
    ? await db
        .select({
          providerId: apiUsageLog.providerId,
          today: sql<number>`count(*) filter (where ${apiUsageLog.createdAt} >= ${startOfDay})::int`,
          month: sql<number>`count(*)::int`,
          failedMonth: sql<number>`count(*) filter (where ${apiUsageLog.ok} = false)::int`,
        })
        .from(apiUsageLog)
        .where(
          and(
            inArray(apiUsageLog.providerId, providerIds),
            eq(apiUsageLog.feature, feature),
            gte(apiUsageLog.createdAt, startOfMonth)
          )
        )
        .groupBy(apiUsageLog.providerId)
    : [];

  const runs = runRows.map((r) => ({
    id: r.id,
    user_id: r.userId,
    project_id: r.projectId,
    types: r.types,
    queries: r.queries,
    hits: r.hits,
    added: r.added,
    updated: r.updated,
    from_cache: r.fromCache,
    ok: r.ok,
    error: r.error,
    created_at: r.createdAt.toISOString(),
  }));
  const recent = runs.slice(0, 25);
  const projectIds = [...new Set(recent.map((r) => r.project_id).filter((v): v is string => Boolean(v)))];
  const [projectNames, people] = await Promise.all([
    projectIds.length
      ? db.select({ id: projects.id, name: projects.name }).from(projects).where(inArray(projects.id, projectIds))
      : Promise.resolve([] as { id: string; name: string }[]),
    // profiles has no email column in PG; labels join the better-auth user.
    dbPeopleByIds(recent.map((r) => r.user_id)),
  ]);
  const typeCount = new Map(typeRows.map((r) => [r.oppType, Number(r.n)]));

  return {
    providers: providerRows.map((p) => ({
      id: p.id,
      name: p.name,
      adapter: p.adapter,
      enabled: p.enabled,
      priority: p.priority,
      daily_limit: p.dailyLimit,
      monthly_limit: p.monthlyLimit,
    })),
    usage: usageRows
      .filter((u) => u.providerId)
      .map((u) => ({ id: u.providerId as string, today: Number(u.today), month: Number(u.month), failedMonth: Number(u.failedMonth) })),
    runs,
    total: Number(totalRow?.n ?? 0),
    myProjects,
    typeCounts: OPP_TYPES.map((t) => typeCount.get(t.id) ?? 0),
    projectNames,
    people,
  };
}

