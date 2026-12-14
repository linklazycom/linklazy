import {
  and,
  arrayContains,
  asc,
  count,
  desc,
  eq,
  gt,
  gte,
  ilike,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { authUser } from "@/lib/auth/schema";
import { getDb } from "@/lib/db/client";
import {
  adminLogs,
  apiKeys,
  creditsLedger,
  linkBlocklist,
  linkClicks,
  linkReports,
  orders,
  pageViews,
  profiles,
  projects,
  shortLinks,
  shortLinkSecrets,
  sites,
  siteSettings,
  siteUnlocks,
} from "@/lib/db/schema";

/**
 * Short links / link analytics / API keys on AdminBolt PostgreSQL
 * (Batch E1). Server-only; this is the only data path for the scope,
 * with no legacy fallback.
 *
 * There is no row-level security on this connection, so the rules the
 * old policies and SQL functions enforced are explicit here:
 *   - user reads/writes are scoped by user_id in the query itself
 *     (a missing row and someone else's row answer the same way);
 *   - link analytics re-check ownership, and admin access re-checks
 *     the actor against PG `profiles` (role = admin, not banned, not
 *     suspended — the Batch D rule);
 *   - every admin write repeats that check inside its transaction
 *     with the profile row locked, locks the target row, and writes
 *     its admin_logs row in the same transaction;
 *   - API-key rows are built from explicit allowlists: `key_hash` is
 *     never selected for display, and no key material is logged.
 *
 * The SQL functions from supabase/sql/034 (record_link_click,
 * link_analytics / link_analytics_data, link_usage_stats) are ported
 * below rather than assumed to exist in PG. Slugs are stored and
 * looked up exactly as before (plain lowercase text in
 * short_links.slug); nothing about slug or visitor hashing changes.
 * Return shapes mirror the old snake_case rows (ISO dates) so the UI
 * and the public API are untouched.
 */

export class LinkDbError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

type Db = ReturnType<typeof getDb>;
export type LinkTx = Parameters<Parameters<Db["transaction"]>[0]>[0];

export const iso = (d: Date | null) => d?.toISOString() ?? null;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (v: string) => UUID_RE.test(v);

/** Postgres error code, possibly wrapped by the driver. */
export function pgErrorCode(err: unknown): string | undefined {
  const e = err as { code?: string; cause?: { code?: string } } | null;
  return e?.code ?? e?.cause?.code;
}

function escapeLike(v: string): string {
  return v.replace(/[\\%_]/g, "\\$&");
}

/** Slug / title / destination substring search (wildcards escaped). */
function linkSearch(q: string): SQL {
  const pattern = `%${escapeLike(q)}%`;
  return or(
    ilike(shortLinks.slug, pattern),
    ilike(shortLinks.title, pattern),
    ilike(shortLinks.destinationUrl, pattern)
  )!;
}

/* ------------------------------------------------------------------ */
/* Link row shape (the old LINK_COLUMNS, plus project_id where shown)  */
/* ------------------------------------------------------------------ */

export const linkColumns = {
  id: shortLinks.id,
  user_id: shortLinks.userId,
  slug: shortLinks.slug,
  destination_url: shortLinks.destinationUrl,
  title: shortLinks.title,
  folder: shortLinks.folder,
  tags: shortLinks.tags,
  is_active: shortLinks.isActive,
  has_password: shortLinks.hasPassword,
  expires_at: shortLinks.expiresAt,
  max_clicks: shortLinks.maxClicks,
  click_count: shortLinks.clickCount,
  last_clicked_at: shortLinks.lastClickedAt,
  disabled_reason: shortLinks.disabledReason,
  created_at: shortLinks.createdAt,
  updated_at: shortLinks.updatedAt,
};

interface LinkColumnsRow {
  id: string;
  user_id: string;
  slug: string;
  destination_url: string;
  title: string | null;
  folder: string | null;
  tags: string[];
  is_active: boolean;
  has_password: boolean;
  expires_at: Date | null;
  max_clicks: number | null;
  click_count: number;
  last_clicked_at: Date | null;
  disabled_reason: string | null;
  created_at: Date;
  updated_at: Date;
}

export function mapLinkRow(r: LinkColumnsRow) {
  return {
    id: r.id,
    user_id: r.user_id,
    slug: r.slug,
    destination_url: r.destination_url,
    title: r.title,
    folder: r.folder,
    tags: r.tags,
    is_active: r.is_active,
    has_password: r.has_password,
    expires_at: iso(r.expires_at),
    max_clicks: r.max_clicks,
    click_count: r.click_count,
    last_clicked_at: iso(r.last_clicked_at),
    disabled_reason: r.disabled_reason,
    created_at: r.created_at.toISOString(),
    updated_at: r.updated_at.toISOString(),
  };
}

/* ------------------------------------------------------------------ */
/* Admin re-checks                                                     */
/* ------------------------------------------------------------------ */

async function adminRow(db: Db | LinkTx, adminId: string, lock: boolean) {
  if (!isUuid(adminId)) return null;
  const q = db
    .select({ role: profiles.role, isBanned: profiles.isBanned, isSuspended: profiles.isSuspended })
    .from(profiles)
    .where(eq(profiles.id, adminId));
  const [row] = lock ? await q.for("update") : await q.limit(1);
  return row && row.role === "admin" && !row.isBanned && !row.isSuspended ? row : null;
}

/** True when the actor is still an active admin in PG (reads). */
export async function isActiveAdminPg(adminId: string): Promise<boolean> {
  return (await adminRow(getDb(), adminId, false)) !== null;
}

/** Same check inside a write transaction, profile row locked. */
async function requireAdminTx(tx: LinkTx, adminId: string): Promise<void> {
  if (!(await adminRow(tx, adminId, true))) throw new LinkDbError("Forbidden", 403);
}

async function logTx(
  tx: LinkTx,
  adminId: string,
  action: string,
  targetTable: string,
  targetId: string | null,
  metadata: unknown
): Promise<void> {
  await tx.insert(adminLogs).values({ adminId, action, targetTable, targetId, metadata });
}

async function flagOwnerTx(tx: LinkTx, adminId: string, userId: string, note: string | null, now: Date) {
  await tx
    .update(profiles)
    .set({ isFlagged: true, flagReason: note ?? "Short-link abuse", flaggedAt: now, flaggedBy: adminId })
    .where(eq(profiles.id, userId));
}

/** Owner labels for admin lists: profile name + better-auth email. */
async function ownerLabels(ids: string[]) {
  const unique = Array.from(new Set(ids.filter(isUuid)));
  if (!unique.length) return [];
  const db = getDb();
  const [profileRows, authRows] = await Promise.all([
    db.select({ id: profiles.id, full_name: profiles.fullName }).from(profiles).where(inArray(profiles.id, unique)),
    db.select({ id: authUser.id, email: authUser.email }).from(authUser).where(inArray(authUser.id, unique)),
  ]);
  const names = new Map(profileRows.map((p) => [p.id, p.full_name]));
  const emails = new Map(authRows.map((a) => [a.id, a.email]));
  return unique
    .filter((id) => names.has(id) || emails.has(id))
    .map((id) => ({ id, full_name: names.get(id) ?? null, email: emails.get(id) ?? null }));
}

/* ------------------------------------------------------------------ */
/* RPC replacements (supabase/sql/034)                                 */
/* ------------------------------------------------------------------ */

export interface ClickRecord {
  linkId: string;
  source: string;
  country: string | null;
  device: string;
  browser: string;
  referrerHost: string | null;
  visitorHash: string | null;
}

/**
 * record_link_click: count + log in one transaction. Returns false
 * only when the link is gone or its click limit is used up; a second
 * click by the same visitor within 10 seconds counts as the same
 * click. The link row is locked first, so the dedupe check, the
 * limit check and the increment cannot race a concurrent click
 * (the old function locked only at the conditional UPDATE).
 */
export async function recordLinkClickPg(click: ClickRecord): Promise<boolean> {
  return getDb().transaction(async (tx) => {
    const [link] = await tx
      .select({ clickCount: shortLinks.clickCount, maxClicks: shortLinks.maxClicks })
      .from(shortLinks)
      .where(eq(shortLinks.id, click.linkId))
      .for("update");
    if (!link) return false;
    if (click.visitorHash) {
      const [recent] = await tx
        .select({ id: linkClicks.id })
        .from(linkClicks)
        .where(
          and(
            eq(linkClicks.linkId, click.linkId),
            eq(linkClicks.visitorHash, click.visitorHash),
            gt(linkClicks.clickedAt, sql`now() - interval '10 seconds'`)
          )
        )
        .limit(1);
      if (recent) return true;
    }
    if (link.maxClicks !== null && link.clickCount >= link.maxClicks) return false;
    await tx
      .update(shortLinks)
      .set({ clickCount: sql`${shortLinks.clickCount} + 1`, lastClickedAt: sql`now()` })
      .where(eq(shortLinks.id, click.linkId));
    await tx.insert(linkClicks).values({
      linkId: click.linkId,
      source: click.source,
      country: click.country,
      device: click.device,
      browser: click.browser,
      referrerHost: click.referrerHost,
      visitorHash: click.visitorHash,
    });
    return true;
  });
}

/**
 * link_analytics_data, ported verbatim: raw recent clicks plus
 * rolled-up old days as one JSON object. Callers go through
 * linkAnalyticsPg below, which proves ownership first.
 */
async function linkAnalyticsDataPg(linkId: string, days: number): Promise<unknown> {
  const res = await getDb().execute(sql`
    with params as (
      select greatest(1, least(coalesce(${days}::integer, 30), 365)) as n
    ),
    win as (
      select ((now() at time zone 'utc')::date - ((select n from params) - 1)) as from_day
    ),
    facts as (
      select r.day, r.dim, r.key, r.clicks::bigint as clicks, r.uniques::bigint as uniques
        from public.link_click_rollups r, win
       where r.link_id = ${linkId}::uuid and r.day >= win.from_day
      union all
      select (c.clicked_at at time zone 'utc')::date as day, d.dim, d.key,
             count(*)::bigint as clicks, count(distinct c.visitor_hash)::bigint as uniques
        from public.link_clicks c
        cross join win
        cross join lateral (values
               ('total'::text,    'all'::text),
               ('source'::text,   c.source),
               ('country'::text,  coalesce(c.country, '??')),
               ('device'::text,   c.device),
               ('browser'::text,  c.browser),
               ('referrer'::text, coalesce(c.referrer_host, '(direct)'))
             ) as d(dim, key)
       where c.link_id = ${linkId}::uuid
         and c.clicked_at >= (win.from_day::timestamp at time zone 'utc')
       group by 1, 2, 3
    )
    select jsonb_build_object(
      'days', (select n from params),
      'from', (select from_day from win),
      'totals', jsonb_build_object(
        'clicks',  coalesce((select sum(clicks)  from facts where dim = 'total'), 0),
        'uniques', coalesce((select sum(uniques) from facts where dim = 'total'), 0),
        'qr',      coalesce((select sum(clicks)  from facts where dim = 'source' and key = 'qr'), 0)
      ),
      'daily', coalesce((
        select jsonb_agg(jsonb_build_object('day', x.day, 'clicks', x.clicks, 'uniques', x.uniques) order by x.day)
          from (select day, sum(clicks) as clicks, sum(uniques) as uniques from facts where dim = 'total' group by day) x
      ), '[]'::jsonb),
      'countries', coalesce((
        select jsonb_agg(jsonb_build_object('key', x.key, 'clicks', x.clicks) order by x.clicks desc)
          from (select key, sum(clicks) as clicks from facts where dim = 'country' group by key order by 2 desc limit 10) x
      ), '[]'::jsonb),
      'devices', coalesce((
        select jsonb_agg(jsonb_build_object('key', x.key, 'clicks', x.clicks) order by x.clicks desc)
          from (select key, sum(clicks) as clicks from facts where dim = 'device' group by key order by 2 desc limit 10) x
      ), '[]'::jsonb),
      'browsers', coalesce((
        select jsonb_agg(jsonb_build_object('key', x.key, 'clicks', x.clicks) order by x.clicks desc)
          from (select key, sum(clicks) as clicks from facts where dim = 'browser' group by key order by 2 desc limit 10) x
      ), '[]'::jsonb),
      'referrers', coalesce((
        select jsonb_agg(jsonb_build_object('key', x.key, 'clicks', x.clicks) order by x.clicks desc)
          from (select key, sum(clicks) as clicks from facts where dim = 'referrer' group by key order by 2 desc limit 10) x
      ), '[]'::jsonb),
      'sources', coalesce((
        select jsonb_agg(jsonb_build_object('key', x.key, 'clicks', x.clicks) order by x.clicks desc)
          from (select key, sum(clicks) as clicks from facts where dim = 'source' group by key order by 2 desc) x
      ), '[]'::jsonb)
    ) as data`);
  return (res.rows[0] as { data?: unknown } | undefined)?.data ?? null;
}

/**
 * link_analytics: only the link's owner gets data, plus an active
 * admin when the caller allows it (dashboard export; the public API
 * and the analytics page stay owner-only, as before). Null otherwise.
 */
export async function linkAnalyticsPg(
  linkId: string,
  days: number,
  access: { userId: string; allowAdmin: boolean }
): Promise<unknown> {
  if (!isUuid(linkId) || !isUuid(access.userId)) return null;
  const [link] = await getDb()
    .select({ userId: shortLinks.userId })
    .from(shortLinks)
    .where(eq(shortLinks.id, linkId))
    .limit(1);
  if (!link) return null;
  if (link.userId !== access.userId && !(access.allowAdmin && (await isActiveAdminPg(access.userId)))) {
    return null;
  }
  return linkAnalyticsDataPg(linkId, days);
}

/** link_usage_stats (admin page only; the caller re-checks the admin). */
async function linkUsageStatsPg() {
  const res = await getDb().execute(sql`
    select
      (select count(*) from public.short_links)::float8 as links,
      (select coalesce(sum(click_count), 0) from public.short_links)::float8 as clicks_total,
      (select count(*) from public.link_clicks where clicked_at > now() - interval '24 hours')::float8 as clicks_24h,
      (select count(*) from public.link_clicks where clicked_at > now() - interval '7 days')::float8 as clicks_7d,
      (select count(*) from public.bio_pages)::float8 as bio_pages,
      (select count(*) from public.bio_pages where is_published and disabled_reason is null)::float8 as bio_published,
      (select coalesce(sum(view_count), 0) from public.bio_pages)::float8 as bio_views,
      (select coalesce(sum(click_count), 0) from public.bio_links)::float8 as bio_link_clicks`);
  const r = res.rows[0] as Record<string, unknown> | undefined;
  if (!r) return null;
  const n = (k: string) => Number(r[k] ?? 0);
  return {
    links: n("links"),
    clicks_total: n("clicks_total"),
    clicks_24h: n("clicks_24h"),
    clicks_7d: n("clicks_7d"),
    bio_pages: n("bio_pages"),
    bio_published: n("bio_published"),
    bio_views: n("bio_views"),
    bio_link_clicks: n("bio_link_clicks"),
  };
}

/* ------------------------------------------------------------------ */
/* Redirect / report / tracking (public, server-side only)             */
/* ------------------------------------------------------------------ */

/** The redirect lookup: exact stored slug, optionally owner-scoped. */
export async function getRedirectLinkPg(slug: string, ownerId?: string) {
  if (ownerId && !isUuid(ownerId)) return null;
  const where = ownerId
    ? and(eq(shortLinks.slug, slug), eq(shortLinks.userId, ownerId))
    : eq(shortLinks.slug, slug);
  const [link] = await getDb()
    .select({
      id: shortLinks.id,
      destination_url: shortLinks.destinationUrl,
      is_active: shortLinks.isActive,
      has_password: shortLinks.hasPassword,
      expires_at: shortLinks.expiresAt,
      max_clicks: shortLinks.maxClicks,
      click_count: shortLinks.clickCount,
      disabled_reason: shortLinks.disabledReason,
    })
    .from(shortLinks)
    .where(where)
    .limit(1);
  return link ? { ...link, expires_at: iso(link.expires_at) } : null;
}

/** Stored password hash for one link (redirect check only, never returned). */
export async function getLinkPasswordHashPg(linkId: string): Promise<string | null> {
  const [row] = await getDb()
    .select({ passwordHash: shortLinkSecrets.passwordHash })
    .from(shortLinkSecrets)
    .where(eq(shortLinkSecrets.linkId, linkId))
    .limit(1);
  return row?.passwordHash ?? null;
}

/** Public abuse report; false when the slug does not exist. */
export async function createLinkReportPg(input: {
  slug: string;
  reason: string;
  details: string | null;
  reporterEmail: string | null;
}): Promise<boolean> {
  const db = getDb();
  const [link] = await db.select({ id: shortLinks.id }).from(shortLinks).where(eq(shortLinks.slug, input.slug)).limit(1);
  if (!link) return false;
  await db.insert(linkReports).values({
    linkId: link.id,
    slug: input.slug,
    reason: input.reason,
    details: input.details,
    reporterEmail: input.reporterEmail,
  });
  return true;
}

/** /api/track beacon: sanitised fields only, user id from the session. */
export async function insertPageViewPg(payload: {
  path: string;
  referrer: string | null;
  utm_source: string | null;
  utm_medium: string | null;
  utm_campaign: string | null;
  userId: string | null;
}): Promise<void> {
  await getDb().insert(pageViews).values({
    path: payload.path,
    referrer: payload.referrer,
    utmSource: payload.utm_source,
    utmMedium: payload.utm_medium,
    utmCampaign: payload.utm_campaign,
    userId: payload.userId && isUuid(payload.userId) ? payload.userId : null,
  });
}

/* ------------------------------------------------------------------ */
/* Owned-link reads (dashboard API + public API)                       */
/* ------------------------------------------------------------------ */

/** QR code: the owner, or an active admin re-checked in PG. */
export async function getLinkForQrPg(id: string, userId: string) {
  if (!isUuid(id) || !isUuid(userId)) return null;
  const [link] = await getDb()
    .select({ slug: shortLinks.slug, user_id: shortLinks.userId })
    .from(shortLinks)
    .where(eq(shortLinks.id, id))
    .limit(1);
  if (!link) return null;
  if (link.user_id !== userId && !(await isActiveAdminPg(userId))) return null;
  return link;
}

export async function exportUserLinksPg(userId: string) {
  const rows = await getDb()
    .select({
      slug: shortLinks.slug,
      destination_url: shortLinks.destinationUrl,
      title: shortLinks.title,
      folder: shortLinks.folder,
      tags: shortLinks.tags,
      is_active: shortLinks.isActive,
      expires_at: shortLinks.expiresAt,
      max_clicks: shortLinks.maxClicks,
      click_count: shortLinks.clickCount,
      disabled_reason: shortLinks.disabledReason,
      created_at: shortLinks.createdAt,
    })
    .from(shortLinks)
    .where(eq(shortLinks.userId, userId))
    .orderBy(desc(shortLinks.createdAt))
    .limit(5000);
  return rows.map((r) => ({ ...r, expires_at: iso(r.expires_at), created_at: r.created_at.toISOString() }));
}

export async function listUserLinksApiPg(
  userId: string,
  f: { q: string; folder: string; tag: string; page: number; perPage: number }
) {
  const conds: SQL[] = [eq(shortLinks.userId, userId)];
  if (f.q) conds.push(linkSearch(f.q));
  if (f.folder) conds.push(eq(shortLinks.folder, f.folder));
  if (f.tag) conds.push(arrayContains(shortLinks.tags, [f.tag]));
  const where = and(...conds);
  const db = getDb();
  const [rows, [total]] = await Promise.all([
    db
      .select(linkColumns)
      .from(shortLinks)
      .where(where)
      .orderBy(desc(shortLinks.createdAt))
      .limit(f.perPage)
      .offset((f.page - 1) * f.perPage),
    db.select({ value: count() }).from(shortLinks).where(where),
  ]);
  return { rows: rows.map(mapLinkRow), total: total?.value ?? 0 };
}

export async function getOwnedLinkPg(id: string, userId: string) {
  if (!isUuid(id)) return null;
  const [row] = await getDb()
    .select(linkColumns)
    .from(shortLinks)
    .where(and(eq(shortLinks.id, id), eq(shortLinks.userId, userId)))
    .limit(1);
  return row ? mapLinkRow(row) : null;
}

/* ------------------------------------------------------------------ */
/* Dashboard pages                                                     */
/* ------------------------------------------------------------------ */

export async function dbDashboardLinks(
  userId: string,
  f: { q: string; status: string; folder: string; tag: string; projectFilter: string; page: number; pageSize: number }
) {
  const db = getDb();
  const now = new Date();
  const conds: SQL[] = [eq(shortLinks.userId, userId)];
  if (f.q) conds.push(linkSearch(f.q));
  if (f.folder) conds.push(eq(shortLinks.folder, f.folder));
  if (f.tag) conds.push(arrayContains(shortLinks.tags, [f.tag]));
  if (f.projectFilter && isUuid(f.projectFilter)) conds.push(eq(shortLinks.projectId, f.projectFilter));
  if (f.status === "active") {
    conds.push(
      eq(shortLinks.isActive, true),
      isNull(shortLinks.disabledReason),
      or(isNull(shortLinks.expiresAt), gt(shortLinks.expiresAt, now))!
    );
  }
  if (f.status === "inactive") conds.push(eq(shortLinks.isActive, false), isNull(shortLinks.disabledReason));
  if (f.status === "expired") conds.push(lte(shortLinks.expiresAt, now));
  if (f.status === "taken_down") conds.push(isNotNull(shortLinks.disabledReason));
  const where = and(...conds);

  const [rows, [total], meta, [all], [profile], projectRows] = await Promise.all([
    db
      .select({
        id: shortLinks.id,
        slug: shortLinks.slug,
        destination_url: shortLinks.destinationUrl,
        title: shortLinks.title,
        folder: shortLinks.folder,
        project_id: shortLinks.projectId,
        tags: shortLinks.tags,
        is_active: shortLinks.isActive,
        has_password: shortLinks.hasPassword,
        expires_at: shortLinks.expiresAt,
        max_clicks: shortLinks.maxClicks,
        click_count: shortLinks.clickCount,
        disabled_reason: shortLinks.disabledReason,
        created_at: shortLinks.createdAt,
      })
      .from(shortLinks)
      .where(where)
      .orderBy(desc(shortLinks.createdAt))
      .limit(f.pageSize)
      .offset((f.page - 1) * f.pageSize),
    db.select({ value: count() }).from(shortLinks).where(where),
    db.select({ folder: shortLinks.folder, tags: shortLinks.tags }).from(shortLinks).where(eq(shortLinks.userId, userId)).limit(1000),
    db.select({ value: count() }).from(shortLinks).where(eq(shortLinks.userId, userId)),
    db.select({ role: profiles.role }).from(profiles).where(eq(profiles.id, userId)).limit(1),
    db
      .select({ id: projects.id, name: projects.name })
      .from(projects)
      .where(eq(projects.userId, userId))
      .orderBy(asc(projects.name))
      .limit(200),
  ]);
  return {
    links: rows.map((r) => ({ ...r, expires_at: iso(r.expires_at), created_at: r.created_at.toISOString() })),
    total: total?.value ?? 0,
    meta,
    allCount: all?.value ?? 0,
    role: profile?.role ?? null,
    projects: projectRows,
  };
}

/** Edit page: own link only (admins use the admin pages), plus own projects. */
export async function dbDashboardLinkEdit(userId: string, id: string) {
  if (!isUuid(id)) return null;
  const db = getDb();
  const [link] = await db
    .select({
      id: shortLinks.id,
      user_id: shortLinks.userId,
      slug: shortLinks.slug,
      destination_url: shortLinks.destinationUrl,
      title: shortLinks.title,
      folder: shortLinks.folder,
      tags: shortLinks.tags,
      is_active: shortLinks.isActive,
      has_password: shortLinks.hasPassword,
      project_id: shortLinks.projectId,
      expires_at: shortLinks.expiresAt,
      max_clicks: shortLinks.maxClicks,
      click_count: shortLinks.clickCount,
      disabled_reason: shortLinks.disabledReason,
      disabled_note: shortLinks.disabledNote,
      created_at: shortLinks.createdAt,
    })
    .from(shortLinks)
    .where(and(eq(shortLinks.id, id), eq(shortLinks.userId, userId)))
    .limit(1);
  if (!link) return null;
  const projectRows = await db
    .select({ id: projects.id, name: projects.name })
    .from(projects)
    .where(eq(projects.userId, userId))
    .orderBy(asc(projects.name))
    .limit(200);
  return {
    link: { ...link, expires_at: iso(link.expires_at), created_at: link.created_at.toISOString() },
    projects: projectRows,
  };
}

export async function dbDashboardLinkHeader(userId: string, id: string) {
  if (!isUuid(id)) return null;
  const [link] = await getDb()
    .select({
      id: shortLinks.id,
      user_id: shortLinks.userId,
      slug: shortLinks.slug,
      title: shortLinks.title,
      click_count: shortLinks.clickCount,
    })
    .from(shortLinks)
    .where(and(eq(shortLinks.id, id), eq(shortLinks.userId, userId)))
    .limit(1);
  return link ?? null;
}

/**
 * Seller analytics: the caller's own sites, then view/unlock rows for
 * exactly those site ids (never ids from user input).
 */
export async function dbDashboardAnalytics(userId: string, since: Date) {
  const db = getDb();
  const siteRows = await db
    .select({ id: sites.id, domain: sites.domain, status: sites.status })
    .from(sites)
    .where(eq(sites.ownerId, userId));
  if (!siteRows.length) return { sites: siteRows, views: [], unlocks: [], walletUnlocks: [] };
  const siteIds = siteRows.map((s) => s.id);
  const [views, unlocks, walletUnlocks] = await Promise.all([
    db
      .select({ path: pageViews.path })
      .from(pageViews)
      .where(
        and(
          gte(pageViews.createdAt, since),
          or(...siteIds.map((id) => ilike(pageViews.path, `%${escapeLike(id)}%`)))!
        )
      ),
    db
      .select({ related_site_id: creditsLedger.relatedSiteId })
      .from(creditsLedger)
      .where(
        and(
          eq(creditsLedger.type, "unlock_spend"),
          inArray(creditsLedger.relatedSiteId, siteIds),
          gte(creditsLedger.createdAt, since)
        )
      ),
    db
      .select({ site_id: siteUnlocks.siteId })
      .from(siteUnlocks)
      .where(and(inArray(siteUnlocks.siteId, siteIds), gte(siteUnlocks.unlockedAt, since))),
  ]);
  return { sites: siteRows, views, unlocks, walletUnlocks };
}

/* ------------------------------------------------------------------ */
/* API keys (hash never selected for display)                          */
/* ------------------------------------------------------------------ */

const apiKeyViewColumns = {
  id: apiKeys.id,
  name: apiKeys.name,
  key_prefix: apiKeys.keyPrefix,
  scopes: apiKeys.scopes,
  last_used_at: apiKeys.lastUsedAt,
  expires_at: apiKeys.expiresAt,
  revoked_at: apiKeys.revokedAt,
  created_at: apiKeys.createdAt,
};

function mapApiKeyView(r: {
  id: string;
  name: string;
  key_prefix: string;
  scopes: string[];
  last_used_at: Date | null;
  expires_at: Date | null;
  revoked_at: Date | null;
  created_at: Date;
}) {
  return {
    id: r.id,
    name: r.name,
    key_prefix: r.key_prefix,
    scopes: r.scopes,
    last_used_at: iso(r.last_used_at),
    expires_at: iso(r.expires_at),
    revoked_at: iso(r.revoked_at),
    created_at: r.created_at.toISOString(),
  };
}

export async function dbDashboardApiKeys(userId: string) {
  const db = getDb();
  const [rows, [profile]] = await Promise.all([
    db
      .select(apiKeyViewColumns)
      .from(apiKeys)
      .where(eq(apiKeys.userId, userId))
      .orderBy(desc(apiKeys.createdAt))
      .limit(100),
    db.select({ role: profiles.role }).from(profiles).where(eq(profiles.id, userId)).limit(1),
  ]);
  return { keys: rows.map(mapApiKeyView), role: profile?.role ?? null };
}

/**
 * Create a key: only the hash is stored. The per-user cap is counted
 * under an advisory lock in the same transaction, so parallel
 * requests cannot both take the last slot. Null = cap reached.
 */
export async function createApiKeyPg(input: {
  userId: string;
  name: string;
  keyPrefix: string;
  keyHash: string;
  scopes: string[];
  expiresAt: Date | null;
  maxActive: number | null;
}) {
  return getDb().transaction(async (tx) => {
    if (input.maxActive !== null) {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`api-keys:${input.userId}`}))`);
      const [active] = await tx
        .select({ value: count() })
        .from(apiKeys)
        .where(and(eq(apiKeys.userId, input.userId), isNull(apiKeys.revokedAt)));
      if ((active?.value ?? 0) >= input.maxActive) return null;
    }
    const [row] = await tx
      .insert(apiKeys)
      .values({
        userId: input.userId,
        name: input.name,
        keyPrefix: input.keyPrefix,
        keyHash: input.keyHash,
        scopes: input.scopes,
        expiresAt: input.expiresAt,
      })
      .returning({
        id: apiKeys.id,
        name: apiKeys.name,
        key_prefix: apiKeys.keyPrefix,
        scopes: apiKeys.scopes,
        expires_at: apiKeys.expiresAt,
        created_at: apiKeys.createdAt,
      });
    return { ...row, expires_at: iso(row.expires_at), created_at: row.created_at.toISOString() };
  });
}

/** Revoke one of the caller's own still-active keys. */
export async function revokeOwnApiKeyPg(id: string, userId: string): Promise<boolean> {
  if (!isUuid(id)) return false;
  const rows = await getDb()
    .update(apiKeys)
    .set({ revokedAt: new Date() })
    .where(and(eq(apiKeys.id, id), eq(apiKeys.userId, userId), isNull(apiKeys.revokedAt)))
    .returning({ id: apiKeys.id });
  return rows.length > 0;
}

/** Public-API auth lookup by hash; the hash itself is not returned. */
export async function findApiKeyByHashPg(keyHash: string) {
  const [key] = await getDb()
    .select({
      id: apiKeys.id,
      user_id: apiKeys.userId,
      scopes: apiKeys.scopes,
      revoked_at: apiKeys.revokedAt,
      expires_at: apiKeys.expiresAt,
      last_used_at: apiKeys.lastUsedAt,
    })
    .from(apiKeys)
    .where(eq(apiKeys.keyHash, keyHash))
    .limit(1);
  return key
    ? { ...key, revoked_at: iso(key.revoked_at), expires_at: iso(key.expires_at), last_used_at: iso(key.last_used_at) }
    : null;
}

/** Key owner's role/ban state plus account creation time (new-account caps). */
export async function apiKeyOwnerPg(userId: string) {
  const db = getDb();
  const [[profile], [account]] = await Promise.all([
    db
      .select({ role: profiles.role, is_banned: profiles.isBanned, is_suspended: profiles.isSuspended })
      .from(profiles)
      .where(eq(profiles.id, userId))
      .limit(1),
    db.select({ createdAt: authUser.createdAt }).from(authUser).where(eq(authUser.id, userId)).limit(1),
  ]);
  return { profile: profile ?? null, createdAt: account?.createdAt.toISOString() ?? null };
}

export async function touchApiKeyPg(id: string): Promise<void> {
  await getDb().update(apiKeys).set({ lastUsedAt: new Date() }).where(eq(apiKeys.id, id));
}

/* ------------------------------------------------------------------ */
/* Admin pages (active admin re-checked in PG; null = not eligible)    */
/* ------------------------------------------------------------------ */

export async function dbAdminLinks(
  adminId: string,
  f: { q: string; status?: string; page: number; pageSize: number }
) {
  if (!(await isActiveAdminPg(adminId))) return null;
  const db = getDb();
  const conds: SQL[] = [];
  if (f.q) conds.push(linkSearch(f.q));
  if (f.status === "disabled") conds.push(isNotNull(shortLinks.disabledReason));
  const where = conds.length ? and(...conds) : undefined;
  const [rows, [total], [all], [disabled], [open], usage] = await Promise.all([
    db
      .select({
        id: shortLinks.id,
        user_id: shortLinks.userId,
        slug: shortLinks.slug,
        destination_url: shortLinks.destinationUrl,
        title: shortLinks.title,
        is_active: shortLinks.isActive,
        expires_at: shortLinks.expiresAt,
        max_clicks: shortLinks.maxClicks,
        click_count: shortLinks.clickCount,
        disabled_reason: shortLinks.disabledReason,
        disabled_note: shortLinks.disabledNote,
        created_at: shortLinks.createdAt,
      })
      .from(shortLinks)
      .where(where)
      .orderBy(desc(shortLinks.createdAt))
      .limit(f.pageSize)
      .offset((f.page - 1) * f.pageSize),
    db.select({ value: count() }).from(shortLinks).where(where),
    db.select({ value: count() }).from(shortLinks),
    db.select({ value: count() }).from(shortLinks).where(isNotNull(shortLinks.disabledReason)),
    db.select({ value: count() }).from(linkReports).where(eq(linkReports.status, "open")),
    linkUsageStatsPg(),
  ]);
  return {
    links: rows.map((r) => ({ ...r, expires_at: iso(r.expires_at), created_at: r.created_at.toISOString() })),
    count: total?.value ?? 0,
    totalLinks: all?.value ?? 0,
    disabledCount: disabled?.value ?? 0,
    openReports: open?.value ?? 0,
    usage,
    owners: await ownerLabels(rows.map((r) => r.user_id)),
  };
}

export async function dbAdminLinkBlocklist(adminId: string) {
  if (!(await isActiveAdminPg(adminId))) return null;
  const rows = await getDb()
    .select({
      id: linkBlocklist.id,
      kind: linkBlocklist.kind,
      value: linkBlocklist.value,
      reason: linkBlocklist.reason,
      created_at: linkBlocklist.createdAt,
    })
    .from(linkBlocklist)
    .orderBy(desc(linkBlocklist.createdAt))
    .limit(500);
  return rows.map((r) => ({ ...r, created_at: r.created_at.toISOString() }));
}

export async function dbAdminLinkReports(adminId: string, status: string) {
  if (!(await isActiveAdminPg(adminId))) return null;
  const db = getDb();
  const reports = await db
    .select({
      id: linkReports.id,
      link_id: linkReports.linkId,
      slug: linkReports.slug,
      reason: linkReports.reason,
      details: linkReports.details,
      reporter_email: linkReports.reporterEmail,
      status: linkReports.status,
      admin_note: linkReports.adminNote,
      created_at: linkReports.createdAt,
    })
    .from(linkReports)
    .where(eq(linkReports.status, status))
    .orderBy(desc(linkReports.createdAt))
    .limit(100);
  const linkIds = Array.from(new Set(reports.map((r) => r.link_id).filter((v): v is string => !!v)));
  const links = linkIds.length
    ? await db
        .select({
          id: shortLinks.id,
          user_id: shortLinks.userId,
          destination_url: shortLinks.destinationUrl,
          disabled_reason: shortLinks.disabledReason,
        })
        .from(shortLinks)
        .where(inArray(shortLinks.id, linkIds))
    : [];
  return {
    reports: reports.map((r) => ({ ...r, created_at: r.created_at.toISOString() })),
    links,
  };
}

export async function dbAdminApiKeys(adminId: string) {
  if (!(await isActiveAdminPg(adminId))) return null;
  const rows = await getDb()
    .select({ ...apiKeyViewColumns, user_id: apiKeys.userId })
    .from(apiKeys)
    .orderBy(desc(apiKeys.createdAt))
    .limit(1000);
  return {
    keys: rows.map((r) => ({ ...mapApiKeyView(r), user_id: r.user_id })),
    owners: await ownerLabels(Array.from(new Set(rows.map((r) => r.user_id))).slice(0, 500)),
  };
}

/** Traffic & analytics: range rows plus exact current/previous counts. */
export async function dbAdminAnalytics(adminId: string, since: Date, prevSince: Date) {
  if (!(await isActiveAdminPg(adminId))) return null;
  const db = getDb();
  const countOf = async (q: Promise<{ value: number }[]>) => (await q)[0]?.value ?? 0;
  const [
    views,
    totalViews,
    prevViews,
    newProfiles,
    newSignups,
    prevSignups,
    newListings,
    prevListings,
    rangeOrders,
    newOrders,
    prevOrders,
    quotaUnlocks,
    walletUnlocks,
    prevQuotaUnlocks,
    prevWalletUnlocks,
  ] = await Promise.all([
    db
      .select({ path: pageViews.path, referrer: pageViews.referrer, utm_source: pageViews.utmSource, created_at: pageViews.createdAt })
      .from(pageViews)
      .where(gte(pageViews.createdAt, since))
      .orderBy(desc(pageViews.createdAt))
      .limit(5000),
    countOf(db.select({ value: count() }).from(pageViews).where(gte(pageViews.createdAt, since))),
    countOf(
      db.select({ value: count() }).from(pageViews).where(and(gte(pageViews.createdAt, prevSince), lt(pageViews.createdAt, since)))
    ),
    db.select({ created_at: profiles.createdAt, role: profiles.role }).from(profiles).where(gte(profiles.createdAt, since)),
    countOf(db.select({ value: count() }).from(profiles).where(gte(profiles.createdAt, since))),
    countOf(
      db.select({ value: count() }).from(profiles).where(and(gte(profiles.createdAt, prevSince), lt(profiles.createdAt, since)))
    ),
    countOf(db.select({ value: count() }).from(sites).where(gte(sites.createdAt, since))),
    countOf(db.select({ value: count() }).from(sites).where(and(gte(sites.createdAt, prevSince), lt(sites.createdAt, since)))),
    db
      .select({ id: orders.id, status: orders.status, price_amount: orders.priceAmount, created_at: orders.createdAt })
      .from(orders)
      .where(gte(orders.createdAt, since)),
    countOf(db.select({ value: count() }).from(orders).where(gte(orders.createdAt, since))),
    countOf(db.select({ value: count() }).from(orders).where(and(gte(orders.createdAt, prevSince), lt(orders.createdAt, since)))),
    countOf(
      db
        .select({ value: count() })
        .from(creditsLedger)
        .where(and(eq(creditsLedger.type, "unlock_spend"), gte(creditsLedger.createdAt, since)))
    ),
    countOf(db.select({ value: count() }).from(siteUnlocks).where(gte(siteUnlocks.unlockedAt, since))),
    countOf(
      db
        .select({ value: count() })
        .from(creditsLedger)
        .where(
          and(eq(creditsLedger.type, "unlock_spend"), gte(creditsLedger.createdAt, prevSince), lt(creditsLedger.createdAt, since))
        )
    ),
    countOf(
      db
        .select({ value: count() })
        .from(siteUnlocks)
        .where(and(gte(siteUnlocks.unlockedAt, prevSince), lt(siteUnlocks.unlockedAt, since)))
    ),
  ]);
  return {
    views: views.map((r) => ({ ...r, created_at: r.created_at.toISOString() })),
    totalViews,
    prevViews,
    newProfiles: newProfiles.map((r) => ({ ...r, created_at: r.created_at.toISOString() })),
    newSignups,
    prevSignups,
    newListings,
    prevListings,
    rangeOrders: rangeOrders.map((r) => ({ ...r, created_at: r.created_at.toISOString() })),
    newOrders,
    prevOrders,
    quotaUnlocks,
    walletUnlocks,
    prevQuotaUnlocks,
    prevWalletUnlocks,
  };
}

/* ------------------------------------------------------------------ */
/* Admin writes (re-check + target lock + admin_logs, one transaction) */
/* ------------------------------------------------------------------ */

/** Takedown / restore one link. Returns the owner to email after commit. */
export async function adminLinkActionPg(input: {
  adminId: string;
  id: string;
  action: "takedown" | "restore";
  note: string | null;
  flagOwner: boolean;
}) {
  return getDb().transaction(async (tx) => {
    await requireAdminTx(tx, input.adminId);
    const [link] = await tx
      .select({ id: shortLinks.id, userId: shortLinks.userId, slug: shortLinks.slug, disabledReason: shortLinks.disabledReason })
      .from(shortLinks)
      .where(eq(shortLinks.id, input.id))
      .for("update");
    if (!link) throw new LinkDbError("Link not found.", 404);
    // owner_banned is managed automatically by the ban trigger — don't let a manual restore fight it.
    if (input.action === "restore" && link.disabledReason === "owner_banned") {
      throw new LinkDbError("This link is off because its owner is banned or suspended. Unban the user instead.", 409);
    }
    const now = new Date();
    await tx
      .update(shortLinks)
      .set(
        input.action === "takedown"
          ? { disabledReason: "admin_takedown", disabledAt: now, disabledNote: input.note, updatedAt: now }
          : { disabledReason: null, disabledAt: null, disabledNote: null, updatedAt: now }
      )
      .where(eq(shortLinks.id, input.id));
    if (input.action === "takedown" && input.flagOwner) {
      await flagOwnerTx(tx, input.adminId, link.userId, input.note, now);
    }
    await logTx(tx, input.adminId, input.action === "takedown" ? "link_takedown" : "link_restore", "short_links", input.id, {
      slug: link.slug,
      note: input.note,
      flag_owner: input.flagOwner,
    });
    return { userId: link.userId, slug: link.slug };
  });
}

export async function adminBlocklistAddPg(input: {
  adminId: string;
  kind: "domain" | "slug";
  value: string;
  reason: string | null;
}): Promise<void> {
  try {
    await getDb().transaction(async (tx) => {
      await requireAdminTx(tx, input.adminId);
      await tx.insert(linkBlocklist).values({
        kind: input.kind,
        value: input.value,
        reason: input.reason,
        createdBy: input.adminId,
      });
      await logTx(tx, input.adminId, "link_blocklist_add", "link_blocklist", null, {
        kind: input.kind,
        value: input.value,
      });
    });
  } catch (err) {
    if (err instanceof LinkDbError) throw err;
    if (pgErrorCode(err) === "23505") throw new LinkDbError("Already on the blocklist.", 409);
    throw new LinkDbError("Could not add to the blocklist.", 500);
  }
}

export async function adminBlocklistRemovePg(adminId: string, id: string): Promise<void> {
  await getDb().transaction(async (tx) => {
    await requireAdminTx(tx, adminId);
    const removed = await tx
      .delete(linkBlocklist)
      .where(eq(linkBlocklist.id, id))
      .returning({ kind: linkBlocklist.kind, value: linkBlocklist.value });
    await logTx(tx, adminId, "link_blocklist_remove", "link_blocklist", id, removed[0] ?? {});
  });
}

/**
 * Resolve an abuse report: dismiss, or take the link down and close
 * every open report for it. Returns the owner to email when this
 * call actually took the link down, else null.
 */
export async function adminReportResolvePg(input: {
  adminId: string;
  id: string;
  action: "takedown" | "dismiss";
  note: string | null;
  flagOwner: boolean;
}) {
  return getDb().transaction(async (tx) => {
    await requireAdminTx(tx, input.adminId);
    const [report] = await tx
      .select({ id: linkReports.id, linkId: linkReports.linkId, slug: linkReports.slug, status: linkReports.status })
      .from(linkReports)
      .where(eq(linkReports.id, input.id))
      .for("update");
    if (!report) throw new LinkDbError("Report not found.", 404);
    if (report.status !== "open") throw new LinkDbError("This report was already handled.", 409);
    const now = new Date();
    const handled = { handledBy: input.adminId, handledAt: now, adminNote: input.note };

    if (input.action === "dismiss") {
      await tx.update(linkReports).set({ status: "dismissed", ...handled }).where(eq(linkReports.id, input.id));
      await logTx(tx, input.adminId, "link_report_dismissed", "link_reports", input.id, {
        slug: report.slug,
        note: input.note,
      });
      return null;
    }

    let notify: { userId: string; slug: string } | null = null;
    if (report.linkId) {
      const [link] = await tx
        .select({ userId: shortLinks.userId, slug: shortLinks.slug, disabledReason: shortLinks.disabledReason })
        .from(shortLinks)
        .where(eq(shortLinks.id, report.linkId))
        .for("update");
      if (link) {
        if (!link.disabledReason) {
          await tx
            .update(shortLinks)
            .set({
              disabledReason: "admin_takedown",
              disabledAt: now,
              disabledNote: input.note ?? `Abuse report ${input.id}`,
              updatedAt: now,
            })
            .where(eq(shortLinks.id, report.linkId));
          notify = { userId: link.userId, slug: link.slug };
        }
        if (input.flagOwner) await flagOwnerTx(tx, input.adminId, link.userId, input.note, now);
      }
      // One takedown settles every open report about the same link.
      await tx
        .update(linkReports)
        .set({ status: "actioned", ...handled })
        .where(and(eq(linkReports.linkId, report.linkId), eq(linkReports.status, "open")));
    } else {
      await tx.update(linkReports).set({ status: "actioned", ...handled }).where(eq(linkReports.id, input.id));
    }
    await logTx(tx, input.adminId, "link_report_takedown", "link_reports", input.id, {
      slug: report.slug,
      note: input.note,
      flag_owner: input.flagOwner,
    });
    return notify;
  });
}

/** Link limits: fixed keys validated by the route, upserted with the log. */
export async function adminLinkSettingsPg(adminId: string, rows: { key: string; value: number }[]): Promise<void> {
  await getDb().transaction(async (tx) => {
    await requireAdminTx(tx, adminId);
    const now = new Date();
    for (const row of rows) {
      await tx
        .insert(siteSettings)
        .values({ key: row.key, value: row.value, updatedBy: adminId, updatedAt: now })
        .onConflictDoUpdate({
          target: siteSettings.key,
          set: { value: row.value, updatedBy: adminId, updatedAt: now },
        });
    }
    await logTx(tx, adminId, "link_settings_update", "site_settings", null, { keys: rows.map((r) => r.key) });
  });
}

/** Admin revoke of one API key; only its prefix is logged or returned. */
export async function adminApiKeyRevokePg(input: { adminId: string; id: string; note: string | null }) {
  return getDb().transaction(async (tx) => {
    await requireAdminTx(tx, input.adminId);
    const [key] = await tx
      .select({
        id: apiKeys.id,
        userId: apiKeys.userId,
        name: apiKeys.name,
        keyPrefix: apiKeys.keyPrefix,
        revokedAt: apiKeys.revokedAt,
      })
      .from(apiKeys)
      .where(eq(apiKeys.id, input.id))
      .for("update");
    if (!key) throw new LinkDbError("Key not found.", 404);
    if (key.revokedAt) throw new LinkDbError("This key is already revoked.", 409);
    await tx
      .update(apiKeys)
      .set({ revokedAt: new Date() })
      .where(and(eq(apiKeys.id, input.id), isNull(apiKeys.revokedAt)));
    await logTx(tx, input.adminId, "api_key_revoke", "api_keys", input.id, {
      key_prefix: key.keyPrefix,
      name: key.name,
      note: input.note,
    });
    return { userId: key.userId, name: key.name, prefix: key.keyPrefix };
  });
}
