import { and, asc, count, desc, eq, gte, inArray, isNotNull } from "drizzle-orm";
import { authUser } from "@/lib/auth/schema";
import { getDb } from "@/lib/db/client";
import { backlinks, profiles, projectKeywords, projects, shortLinks } from "@/lib/db/schema";
import type { PersonRow } from "@/lib/admin-seo";

/**
 * Project page reads on AdminBolt PostgreSQL (Batch E2).
 *
 * No RLS stands in front of these queries: dashboard reads are scoped
 * by the signed-in user's id on every table (keywords only through the
 * caller's own project ids, short links/backlinks by user_id as well),
 * and admin reads re-check the role in PG profiles and refuse
 * banned/suspended admins, on top of the admin layout gate. Payloads
 * are explicit field lists in the snake_case shape the pages already
 * consumed, dates as ISO strings. `profiles` has no email column in
 * PG, so owner labels join the better-auth user table.
 */
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const iso = (v: Date | null) => v?.toISOString() ?? null;

/** True only for a PG admin who is neither banned nor suspended. */
export async function recheckAdminPg(adminId: string): Promise<boolean> {
  if (!UUID_RE.test(adminId)) return false;
  const [row] = await getDb()
    .select({ role: profiles.role, isBanned: profiles.isBanned, isSuspended: profiles.isSuspended })
    .from(profiles)
    .where(eq(profiles.id, adminId))
    .limit(1);
  return Boolean(row && row.role === "admin" && !row.isBanned && !row.isSuspended);
}

/** Owner labels for admin pages; caller has already passed the admin re-check. */
export async function dbPeopleByIds(ids: string[]): Promise<PersonRow[]> {
  const clean = [...new Set(ids.filter((id) => UUID_RE.test(id)))].slice(0, 1000);
  if (!clean.length) return [];
  const rows = await getDb()
    .select({ id: profiles.id, fullName: profiles.fullName, email: authUser.email })
    .from(profiles)
    .leftJoin(authUser, eq(authUser.id, profiles.id))
    .where(inArray(profiles.id, clean));
  return rows.map((r) => ({ id: r.id, full_name: r.fullName, email: r.email }));
}

export async function dbOwnProjects(userId: string) {
  if (!UUID_RE.test(userId)) return { list: [], paused: new Set<string>(), kwCount: new Map<string, number>(), linkCount: new Map<string, number>() };
  const db = getDb();
  const [rows, pausedRows] = await Promise.all([
    db
      .select({
        id: projects.id,
        name: projects.name,
        canonical_url: projects.canonicalUrl,
        domain: projects.domain,
        niche: projects.niche,
        country: projects.country,
        language: projects.language,
        createdAt: projects.createdAt,
      })
      .from(projects)
      .where(eq(projects.userId, userId))
      .orderBy(desc(projects.createdAt))
      .limit(1000),
    db.select({ id: projects.id }).from(projects).where(and(eq(projects.userId, userId), isNotNull(projects.suspendedAt))).limit(1000),
  ]);
  const list = rows.map(({ createdAt, ...r }) => ({ ...r, created_at: createdAt.toISOString() }));
  const kwCount = new Map<string, number>();
  const linkCount = new Map<string, number>();
  const ids = list.map((p) => p.id);
  if (ids.length > 0) {
    const [kws, lnks] = await Promise.all([
      db
        .select({ projectId: projectKeywords.projectId, value: count() })
        .from(projectKeywords)
        .where(inArray(projectKeywords.projectId, ids))
        .groupBy(projectKeywords.projectId),
      db
        .select({ projectId: shortLinks.projectId, value: count() })
        .from(shortLinks)
        .where(and(eq(shortLinks.userId, userId), inArray(shortLinks.projectId, ids)))
        .groupBy(shortLinks.projectId),
    ]);
    for (const k of kws) kwCount.set(k.projectId, k.value);
    for (const l of lnks) if (l.projectId) linkCount.set(l.projectId, l.value);
  }
  return { list, paused: new Set(pausedRows.map((r) => r.id)), kwCount, linkCount };
}

export async function dbOwnProjectCount(userId: string): Promise<number> {
  if (!UUID_RE.test(userId)) return 0;
  const [{ value }] = await getDb().select({ value: count() }).from(projects).where(eq(projects.userId, userId));
  return value;
}

/** The owner's workspace only: another user's id (admin included) is null. */
export async function dbOwnProject(userId: string, id: string) {
  if (!UUID_RE.test(userId) || !UUID_RE.test(id)) return null;
  const db = getDb();
  const [row] = await db
    .select({
      id: projects.id,
      user_id: projects.userId,
      name: projects.name,
      canonical_url: projects.canonicalUrl,
      domain: projects.domain,
      description: projects.description,
      niche: projects.niche,
      country: projects.country,
      language: projects.language,
      competitors: projects.competitors,
      notes: projects.notes,
      createdAt: projects.createdAt,
      suspendedAt: projects.suspendedAt,
    })
    .from(projects)
    .where(and(eq(projects.id, id), eq(projects.userId, userId)))
    .limit(1);
  if (!row) return null;
  const { createdAt, suspendedAt, ...rest } = row;
  const project = { ...rest, created_at: createdAt.toISOString() };

  const [keywords, links, linkTotal, blRows, blTotal] = await Promise.all([
    db
      .select({ keyword: projectKeywords.keyword })
      .from(projectKeywords)
      .where(eq(projectKeywords.projectId, id))
      .orderBy(asc(projectKeywords.createdAt))
      .limit(1000),
    db
      .select({
        id: shortLinks.id,
        slug: shortLinks.slug,
        title: shortLinks.title,
        click_count: shortLinks.clickCount,
        is_active: shortLinks.isActive,
        disabled_reason: shortLinks.disabledReason,
      })
      .from(shortLinks)
      .where(and(eq(shortLinks.userId, userId), eq(shortLinks.projectId, id)))
      .orderBy(desc(shortLinks.createdAt))
      .limit(10),
    db.select({ value: count() }).from(shortLinks).where(and(eq(shortLinks.userId, userId), eq(shortLinks.projectId, id))),
    db
      .select({ id: backlinks.id, source_url: backlinks.sourceUrl, status: backlinks.status })
      .from(backlinks)
      .where(and(eq(backlinks.userId, userId), eq(backlinks.projectId, id)))
      .orderBy(desc(backlinks.createdAt))
      .limit(5),
    db.select({ value: count() }).from(backlinks).where(and(eq(backlinks.userId, userId), eq(backlinks.projectId, id))),
  ]);
  return {
    project,
    paused: Boolean(suspendedAt),
    keywords,
    links,
    linkCount: linkTotal[0]?.value ?? 0,
    backlinks: blRows,
    backlinkCount: blTotal[0]?.value ?? 0,
  };
}

/** Admin overview, or null when the PG admin re-check fails. */
export async function dbAdminProjects(adminId: string) {
  if (!(await recheckAdminPg(adminId))) return null;
  const db = getDb();
  const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000);
  const [total, week, month, kw, rows] = await Promise.all([
    db.select({ value: count() }).from(projects),
    db.select({ value: count() }).from(projects).where(gte(projects.createdAt, daysAgo(7))),
    db.select({ value: count() }).from(projects).where(gte(projects.createdAt, daysAgo(30))),
    db.select({ value: count() }).from(projectKeywords),
    db
      .select({
        id: projects.id,
        user_id: projects.userId,
        name: projects.name,
        domain: projects.domain,
        niche: projects.niche,
        country: projects.country,
        createdAt: projects.createdAt,
        suspendedAt: projects.suspendedAt,
        suspended_reason: projects.suspendedReason,
      })
      .from(projects)
      .orderBy(desc(projects.createdAt))
      .limit(1000),
  ]);
  return {
    total: total[0]?.value ?? 0,
    week: week[0]?.value ?? 0,
    month: month[0]?.value ?? 0,
    keywords: kw[0]?.value ?? 0,
    rows: rows.map(({ createdAt, suspendedAt, ...r }) => ({
      ...r,
      created_at: createdAt.toISOString(),
      suspended_at: iso(suspendedAt),
    })) as Record<string, unknown>[],
  };
}
