import { and, asc, count, desc, eq, gte, ilike, inArray, ne, or, sql, type SQL } from "drizzle-orm";
import { NextResponse } from "next/server";
import { getDb } from "@/lib/db/client";
import {
  adminLogs,
  outreachCampaigns,
  outreachContacts,
  outreachEvents,
  outreachImports,
  outreachSends,
  outreachSuppressions,
  outreachTicketMessages,
  outreachTickets,
  profiles,
  sites,
  siteSettings,
} from "@/lib/db/schema";
import type { Tx } from "@/lib/db/money/wallet";
import type { CampaignInput, CampaignPatch } from "@/lib/outreach/campaign";
import { CONTACTS_PER_PAGE, type ContactFilters } from "@/lib/outreach/filters";
import type { ImportPlan } from "@/lib/outreach/import";
import { OUTREACH_INBOX_LINK_KEY, OUTREACH_NOTIFY_KEY } from "@/lib/outreach/notify";
import type { TicketPatch } from "@/lib/outreach/reply";
import { CONTACT_STATUSES, HOLD_REASONS, validateContactPatch, type ContactSource, type HoldReason } from "@/lib/outreach/rules";
import { OUTREACH_SENDER_ADDRESS_KEY, OUTREACH_SENDER_NAME_KEY } from "@/lib/outreach/sender";

/**
 * Outreach data on AdminBolt PostgreSQL (migration Batch E3). Server-only.
 *
 * There is no row-level security on this connection, so the old admin-only
 * RLS policies are explicit here: every admin entry point re-checks the
 * actor against PG `profiles` (role must still be admin, neither banned
 * nor suspended -- stricter than lib/require-admin.ts / the admin layout,
 * which do not refuse suspended admins). Writes do that check inside the
 * transaction with the profile row locked, and any admin_logs row the old
 * code wrote is written in that same transaction. Field sets are explicit
 * allowlists built from the pure validators -- no caller-supplied column
 * names, no generic table/setting proxy. Return shapes mirror the old
 * snake_case rows (ISO dates) so the admin UI is untouched.
 *
 * The suppression triggers (scripts/cutover/triggers.sql) remain the
 * database-level backstop: adding a suppression still moves a matching
 * active/held contact out of those statuses, and a suppressed contact can
 * never be written back to active/held. The public unsubscribe helpers at
 * the bottom are the only non-admin functions here; callers must have
 * verified the signed token first.
 */

export class OutreachError extends Error {
  status: number;
  field?: string;
  constructor(message: string, status = 400, field?: string) {
    super(message);
    this.status = status;
    this.field = field;
  }
}

/** Sanitized route error: known OutreachErrors keep their message, anything else is generic. */
export function outreachErrorResponse(err: unknown, fallback: string): NextResponse {
  if (err instanceof OutreachError) {
    return NextResponse.json({ error: err.message, ...(err.field ? { field: err.field } : {}) }, { status: err.status });
  }
  return NextResponse.json({ error: fallback }, { status: 500 });
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isOutreachUuid = (v: unknown): v is string => typeof v === "string" && UUID_RE.test(v);
const iso = (d: Date | null) => d?.toISOString() ?? null;

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** The slice of getGuardUser() the page reads need. */
export interface OutreachViewer {
  id: string;
  role: string;
  isBanned: boolean;
  isSuspended: boolean;
}

/** PG role/ban/suspension re-check. Guard ids are UUIDs in PG mode; anything else must not reach a uuid column. */
export async function isOutreachAdminPg(adminId: string): Promise<boolean> {
  if (!isOutreachUuid(adminId)) return false;
  const [row] = await getDb()
    .select({ role: profiles.role, isBanned: profiles.isBanned, isSuspended: profiles.isSuspended })
    .from(profiles)
    .where(eq(profiles.id, adminId))
    .limit(1);
  return !!row && row.role === "admin" && !row.isBanned && !row.isSuspended;
}

export async function assertOutreachAdmin(adminId: string): Promise<void> {
  if (!(await isOutreachAdminPg(adminId))) throw new OutreachError("Forbidden", 403);
}

/** Page gate: guard fields first, then the PG re-check. Null/false means render nothing. */
export async function outreachViewerOk(viewer: OutreachViewer | null): Promise<boolean> {
  if (!viewer || viewer.role !== "admin" || viewer.isBanned || viewer.isSuspended) return false;
  return isOutreachAdminPg(viewer.id);
}

/** Same check inside a write transaction, profile row locked. */
export async function requireOutreachAdminTx(tx: Tx, adminId: string): Promise<void> {
  if (!isOutreachUuid(adminId)) throw new OutreachError("Forbidden", 403);
  const [row] = await tx
    .select({ role: profiles.role, isBanned: profiles.isBanned, isSuspended: profiles.isSuspended })
    .from(profiles)
    .where(eq(profiles.id, adminId))
    .for("update");
  if (!row || row.role !== "admin" || row.isBanned || row.isSuspended) throw new OutreachError("Forbidden", 403);
}

export async function logOutreachAdminTx(
  tx: Tx,
  adminId: string,
  action: string,
  targetTable: string,
  targetId: string | null,
  metadata: Record<string, unknown>
): Promise<void> {
  await tx.insert(adminLogs).values({ adminId, action, targetTable, targetId, metadata });
}

/** Standalone audit row for work that happened outside a DB transaction (a push run, a provider call). */
export async function logOutreachAdmin(
  adminId: string,
  action: string,
  targetTable: string,
  targetId: string | null,
  metadata: Record<string, unknown> = {}
): Promise<void> {
  await getDb().transaction(async (tx) => {
    await requireOutreachAdminTx(tx, adminId);
    await logOutreachAdminTx(tx, adminId, action, targetTable, targetId, metadata);
  });
}

async function upsertSettingTx(tx: Tx, adminId: string, key: string, value: unknown, now: Date): Promise<void> {
  await tx
    .insert(siteSettings)
    .values({ key, value, updatedBy: adminId, updatedAt: now })
    .onConflictDoUpdate({ target: siteSettings.key, set: { value, updatedBy: adminId, updatedAt: now } });
}

// ---------------------------------------------------------------------------
// Contact filters (shared by the contacts page and the CSV export). Values
// were allowlisted by parseContactFilters; the search text is bound as a
// parameter, never interpolated, and contains no LIKE wildcards.
// ---------------------------------------------------------------------------
function contactConditions(f: ContactFilters): SQL[] {
  const conds: SQL[] = [];
  if (f.status) conds.push(eq(outreachContacts.status, f.status));
  if (f.source) conds.push(eq(outreachContacts.source, f.source));
  if (f.country) conds.push(eq(outreachContacts.country, f.country));
  if (f.tag) conds.push(sql`${outreachContacts.tags} @> ARRAY[${f.tag}]::text[]`);
  if (f.q) {
    const like = `%${f.q}%`;
    conds.push(or(ilike(outreachContacts.email, like), ilike(outreachContacts.fullName, like), ilike(outreachContacts.company, like))!);
  }
  return conds;
}

async function heldCountsPg(): Promise<{ reason: HoldReason; count: number }[]> {
  const rows = await getDb()
    .select({ reason: outreachContacts.holdReason, n: count() })
    .from(outreachContacts)
    .where(eq(outreachContacts.status, "held"))
    .groupBy(outreachContacts.holdReason);
  const byReason = new Map(rows.map((r) => [r.reason, r.n]));
  return HOLD_REASONS.map((reason) => ({ reason, count: byReason.get(reason) ?? 0 }));
}

// ---------------------------------------------------------------------------
// Admin page reads. Callers pass a viewer that already passed
// outreachViewerOk(); these still take the id and re-assert, so no caller
// can skip the check by accident.
// ---------------------------------------------------------------------------

export async function outreachOverviewPg(adminId: string, since7: string) {
  await assertOutreachAdmin(adminId);
  const db = getDb();
  const [byStatus, held, imports, suppressions, suppressionTotal, activeCampaigns, eventsWeek, newTickets] = await Promise.all([
    db.select({ status: outreachContacts.status, n: count() }).from(outreachContacts).groupBy(outreachContacts.status),
    heldCountsPg(),
    db
      .select({
        id: outreachImports.id, fileName: outreachImports.fileName, source: outreachImports.source,
        totalRows: outreachImports.totalRows, added: outreachImports.added, held: outreachImports.held,
        invalid: outreachImports.invalid, duplicates: outreachImports.duplicates,
        suppressed: outreachImports.suppressed, createdAt: outreachImports.createdAt,
      })
      .from(outreachImports).orderBy(desc(outreachImports.createdAt)).limit(5),
    db
      .select({ id: outreachSuppressions.id, email: outreachSuppressions.email, reason: outreachSuppressions.reason, createdAt: outreachSuppressions.createdAt })
      .from(outreachSuppressions).orderBy(desc(outreachSuppressions.createdAt)).limit(30),
    db.select({ n: count() }).from(outreachSuppressions),
    db.select({ n: count() }).from(outreachCampaigns).where(eq(outreachCampaigns.status, "active")),
    db.select({ n: count() }).from(outreachEvents).where(gte(outreachEvents.createdAt, new Date(since7))),
    db.select({ n: count() }).from(outreachTickets).where(eq(outreachTickets.status, "new")),
  ]);
  const statusMap = new Map(byStatus.map((r) => [r.status, r.n]));
  return {
    statusCounts: CONTACT_STATUSES.map((s) => statusMap.get(s) ?? 0),
    heldCounts: held.map((h) => h.count),
    imports: imports.map((i) => ({
      id: i.id, file_name: i.fileName, source: i.source, total_rows: i.totalRows, added: i.added,
      held: i.held, invalid: i.invalid, duplicates: i.duplicates, suppressed: i.suppressed,
      created_at: i.createdAt.toISOString(),
    })),
    suppressions: suppressions.map((s) => ({ id: s.id, email: s.email, reason: s.reason, created_at: s.createdAt.toISOString() })),
    suppressionTotal: suppressionTotal[0]?.n ?? 0,
    activeCampaigns: activeCampaigns[0]?.n ?? 0,
    eventsWeek: eventsWeek[0]?.n ?? 0,
    newTickets: newTickets[0]?.n ?? 0,
  };
}

export async function outreachCampaignsPg(adminId: string) {
  await assertOutreachAdmin(adminId);
  const db = getDb();
  const [campaigns, sendStats, siteRows] = await Promise.all([
    db
      .select({
        id: outreachCampaigns.id, name: outreachCampaigns.name, status: outreachCampaigns.status,
        pauseReason: outreachCampaigns.pauseReason, sequenceId: outreachCampaigns.sequenceId,
        sequenceName: outreachCampaigns.sequenceName, dailyCap: outreachCampaigns.dailyCap,
        filterTag: outreachCampaigns.filterTag, filterCountry: outreachCampaigns.filterCountry,
        filterSource: outreachCampaigns.filterSource, siteIds: outreachCampaigns.siteIds,
        lastPushAt: outreachCampaigns.lastPushAt, lastPushSummary: outreachCampaigns.lastPushSummary,
        createdAt: outreachCampaigns.createdAt,
      })
      .from(outreachCampaigns).orderBy(desc(outreachCampaigns.createdAt)).limit(50),
    // Aggregated in PG: the old read fetched up to 50,000 send rows and
    // counted in JS, silently under-counting past that cap.
    db
      .select({ campaignId: outreachSends.campaignId, status: outreachSends.status, n: count() })
      .from(outreachSends)
      .groupBy(outreachSends.campaignId, outreachSends.status),
    db
      .select({ id: sites.id, domain: sites.domain, niche: sites.niche, priceAmount: sites.priceAmount })
      .from(sites).where(eq(sites.status, "approved")).orderBy(asc(sites.domain)).limit(200),
  ]);
  const stats = new Map<string, Record<string, number>>();
  for (const r of sendStats) {
    const m = stats.get(r.campaignId) ?? {};
    m[r.status] = r.n;
    stats.set(r.campaignId, m);
  }
  return {
    campaigns: campaigns.map((c) => ({
      id: c.id, name: c.name, status: c.status, pause_reason: c.pauseReason, sequence_id: c.sequenceId,
      sequence_name: c.sequenceName, daily_cap: c.dailyCap, filter_tag: c.filterTag,
      filter_country: c.filterCountry, filter_source: c.filterSource, site_ids: c.siteIds,
      last_push_at: iso(c.lastPushAt), last_push_summary: c.lastPushSummary, created_at: c.createdAt.toISOString(),
    })),
    stats,
    sites: siteRows.map((s) => ({ id: s.id, domain: s.domain, niche: s.niche, price_amount: s.priceAmount })),
  };
}

export async function outreachContactsPg(adminId: string, f: ContactFilters) {
  await assertOutreachAdmin(adminId);
  const db = getDb();
  const conds = contactConditions(f);
  const where = conds.length ? and(...conds) : undefined;
  const [rows, totalRows, held] = await Promise.all([
    db
      .select({
        id: outreachContacts.id, email: outreachContacts.email, fullName: outreachContacts.fullName,
        company: outreachContacts.company, website: outreachContacts.website, country: outreachContacts.country,
        countrySource: outreachContacts.countrySource, source: outreachContacts.source, status: outreachContacts.status,
        holdReason: outreachContacts.holdReason, isRole: outreachContacts.isRole, tags: outreachContacts.tags,
        createdAt: outreachContacts.createdAt,
      })
      .from(outreachContacts).where(where).orderBy(desc(outreachContacts.createdAt))
      .limit(CONTACTS_PER_PAGE).offset((f.page - 1) * CONTACTS_PER_PAGE),
    db.select({ n: count() }).from(outreachContacts).where(where),
    heldCountsPg(),
  ]);
  return {
    data: rows.map((c) => ({
      id: c.id, email: c.email, full_name: c.fullName, company: c.company, website: c.website,
      country: c.country, country_source: c.countrySource, source: c.source, status: c.status,
      hold_reason: c.holdReason, is_role: c.isRole, tags: c.tags, created_at: c.createdAt.toISOString(),
    })),
    count: totalRows[0]?.n ?? 0,
    heldCounts: held,
  };
}

export async function outreachExportPg(adminId: string, f: ContactFilters, maxRows: number) {
  await assertOutreachAdmin(adminId);
  const conds = contactConditions(f);
  const rows = await getDb()
    .select({
      email: outreachContacts.email, fullName: outreachContacts.fullName, company: outreachContacts.company,
      website: outreachContacts.website, country: outreachContacts.country, source: outreachContacts.source,
      status: outreachContacts.status, holdReason: outreachContacts.holdReason, tags: outreachContacts.tags,
      notes: outreachContacts.notes, createdAt: outreachContacts.createdAt,
    })
    .from(outreachContacts).where(conds.length ? and(...conds) : undefined)
    .orderBy(desc(outreachContacts.createdAt)).limit(Math.max(1, Math.min(maxRows, 20_000)));
  return rows.map((r) => ({
    email: r.email, full_name: r.fullName, company: r.company, website: r.website, country: r.country,
    source: r.source, status: r.status, hold_reason: r.holdReason, tags: r.tags, notes: r.notes,
    created_at: r.createdAt.toISOString(),
  }));
}

export async function outreachTicketsPg(
  adminId: string,
  input: { status: string; kind: string; open: boolean; page: number; perPage: number }
) {
  await assertOutreachAdmin(adminId);
  const db = getDb();
  const conds: SQL[] = [];
  if (input.status) conds.push(eq(outreachTickets.status, input.status));
  else if (input.open) conds.push(ne(outreachTickets.status, "closed"));
  if (input.kind) conds.push(eq(outreachTickets.kind, input.kind));
  const where = conds.length ? and(...conds) : undefined;
  const [rows, totalRows, newRows, settingRows] = await Promise.all([
    db
      .select({
        id: outreachTickets.id, email: outreachTickets.email, subject: outreachTickets.subject,
        status: outreachTickets.status, kind: outreachTickets.kind, replyCount: outreachTickets.replyCount,
        lastReplyAt: outreachTickets.lastReplyAt, lastReplyPreview: outreachTickets.lastReplyPreview,
        campaignName: outreachCampaigns.name,
      })
      .from(outreachTickets)
      .leftJoin(outreachCampaigns, eq(outreachCampaigns.id, outreachTickets.campaignId))
      .where(where)
      .orderBy(sql`${outreachTickets.lastReplyAt} desc nulls last`)
      .limit(input.perPage).offset((input.page - 1) * input.perPage),
    db.select({ n: count() }).from(outreachTickets).where(where),
    db.select({ n: count() }).from(outreachTickets).where(eq(outreachTickets.status, "new")),
    db.select({ key: siteSettings.key, value: siteSettings.value }).from(siteSettings)
      .where(inArray(siteSettings.key, [OUTREACH_NOTIFY_KEY, OUTREACH_INBOX_LINK_KEY])),
  ]);
  return {
    data: rows.map((t) => ({
      id: t.id, email: t.email, subject: t.subject, status: t.status, kind: t.kind,
      reply_count: t.replyCount, last_reply_at: iso(t.lastReplyAt), last_reply_preview: t.lastReplyPreview,
      campaign_name: t.campaignName,
    })),
    count: totalRows[0]?.n ?? 0,
    newCount: newRows[0]?.n ?? 0,
    settingRows,
  };
}

export async function outreachTicketPg(adminId: string, id: string) {
  await assertOutreachAdmin(adminId);
  if (!isOutreachUuid(id)) return null;
  const db = getDb();
  const [ticket] = await db
    .select({
      id: outreachTickets.id, contactId: outreachTickets.contactId, email: outreachTickets.email,
      subject: outreachTickets.subject, conversationId: outreachTickets.conversationId,
      status: outreachTickets.status, kind: outreachTickets.kind, replyCount: outreachTickets.replyCount,
      createdAt: outreachTickets.createdAt, campaignName: outreachCampaigns.name,
    })
    .from(outreachTickets)
    .leftJoin(outreachCampaigns, eq(outreachCampaigns.id, outreachTickets.campaignId))
    .where(eq(outreachTickets.id, id)).limit(1);
  if (!ticket) return null;
  const [messages, contactRows, suppressedRows, linkRows] = await Promise.all([
    db.select({ id: outreachTicketMessages.id, kind: outreachTicketMessages.kind, body: outreachTicketMessages.body, createdAt: outreachTicketMessages.createdAt })
      .from(outreachTicketMessages).where(eq(outreachTicketMessages.ticketId, id))
      .orderBy(asc(outreachTicketMessages.createdAt)).limit(200),
    db.select({ fullName: outreachContacts.fullName, company: outreachContacts.company, website: outreachContacts.website, country: outreachContacts.country, status: outreachContacts.status })
      .from(outreachContacts).where(eq(outreachContacts.id, ticket.contactId)).limit(1),
    db.select({ id: outreachSuppressions.id }).from(outreachSuppressions).where(eq(outreachSuppressions.email, ticket.email)).limit(1),
    db.select({ value: siteSettings.value }).from(siteSettings).where(eq(siteSettings.key, OUTREACH_INBOX_LINK_KEY)).limit(1),
  ]);
  const c = contactRows[0];
  return {
    ticket: {
      id: ticket.id, contact_id: ticket.contactId, email: ticket.email, subject: ticket.subject,
      conversation_id: ticket.conversationId, status: ticket.status, kind: ticket.kind,
      reply_count: ticket.replyCount, created_at: ticket.createdAt.toISOString(), campaign_name: ticket.campaignName,
    },
    messages: messages.map((m) => ({ id: m.id, kind: m.kind, body: m.body, created_at: m.createdAt.toISOString() })),
    contact: c ? { full_name: c.fullName, company: c.company, website: c.website, country: c.country, status: c.status } : null,
    suppressed: suppressedRows.length > 0,
    inboxTemplate: typeof linkRows[0]?.value === "string" ? (linkRows[0].value as string) : null,
  };
}

/**
 * Delivery report. The two aggregates are the old
 * outreach_delivery_stats_core / outreach_delivery_daily_core SQL
 * (SQL 052) verbatim, with the day cast to text so node-pg does
 * not turn a UTC date into a local-midnight Date; the admin-only wrapper
 * functions are replaced by assertOutreachAdmin above.
 */
export async function outreachDeliveryPg(adminId: string, days: number) {
  await assertOutreachAdmin(adminId);
  const db = getDb();
  const dailyDays = Math.min(days, 14);
  const [stats, daily, lastEvent, failed, bounces, recent] = await Promise.all([
    db.execute(sql`
      with win as (select now() - make_interval(days => greatest(1, least(coalesce(${days}::integer, 30), 365))) as since)
      select
        s.campaign_id,
        coalesce(k.name, '(deleted campaign)') as campaign_name,
        count(*) as total,
        count(*) filter (where s.status = 'queued') as queued,
        count(*) filter (where s.status = 'push_failed') as push_failed,
        count(*) filter (where s.status not in ('queued', 'push_failed')) as handed_over,
        count(*) filter (where s.status in ('sent', 'finished', 'replied', 'unsubscribed', 'bounced')) as sent,
        count(*) filter (where s.status = 'bounced') as bounced,
        count(*) filter (where s.status = 'replied') as replied,
        count(*) filter (where s.status = 'unsubscribed') as unsubscribed,
        count(*) filter (where exists (select 1 from public.outreach_events e where e.send_id = s.id and e.event = 'email-opened')) as opened,
        count(*) filter (where exists (select 1 from public.outreach_events e where e.send_id = s.id and e.event = 'email-link-clicked')) as clicked,
        count(*) filter (where s.status = 'pushed' and s.pushed_at < now() - interval '2 days') as stuck
      from public.outreach_sends s
      left join public.outreach_campaigns k on k.id = s.campaign_id
      where s.created_at >= (select since from win)
      group by s.campaign_id, k.name
      order by 3 desc`),
    db.execute(sql`
      with win as (select now() - make_interval(days => greatest(1, least(coalesce(${dailyDays}::integer, 14), 90))) as since)
      select ((s.pushed_at at time zone 'UTC')::date)::text as day, 'pushed'::text as metric, count(*) as n
      from public.outreach_sends s
      where s.pushed_at >= (select since from win)
      group by 1
      union all
      select ((coalesce(e.occurred_at, e.created_at) at time zone 'UTC')::date)::text, e.event, count(*)
      from public.outreach_events e
      where coalesce(e.occurred_at, e.created_at) >= (select since from win)
      group by 1, 2`),
    db.select({ createdAt: outreachEvents.createdAt }).from(outreachEvents).orderBy(desc(outreachEvents.createdAt)).limit(1),
    db.select({ id: outreachSends.id, error: outreachSends.error, attempts: outreachSends.attempts, createdAt: outreachSends.createdAt, email: outreachContacts.email })
      .from(outreachSends).leftJoin(outreachContacts, eq(outreachContacts.id, outreachSends.contactId))
      .where(eq(outreachSends.status, "push_failed")).orderBy(desc(outreachSends.createdAt)).limit(20),
    db.select({ id: outreachEvents.id, email: outreachEvents.email, occurredAt: outreachEvents.occurredAt, createdAt: outreachEvents.createdAt, detail: outreachEvents.detail })
      .from(outreachEvents).where(eq(outreachEvents.event, "email-bounced")).orderBy(desc(outreachEvents.createdAt)).limit(20),
    db.select({ id: outreachEvents.id, event: outreachEvents.event, email: outreachEvents.email, occurredAt: outreachEvents.occurredAt, createdAt: outreachEvents.createdAt })
      .from(outreachEvents).orderBy(desc(outreachEvents.createdAt)).limit(25),
  ]);
  return {
    stats: stats.rows as Record<string, unknown>[],
    daily: daily.rows as { day: string; metric: string; n: number | string }[],
    lastEventAt: lastEvent[0]?.createdAt.toISOString() ?? null,
    failed: failed.map((f) => ({ id: f.id, error: f.error, attempts: f.attempts, created_at: f.createdAt.toISOString(), email: f.email })),
    bounces: bounces.map((b) => ({ id: b.id, email: b.email, occurred_at: iso(b.occurredAt), created_at: b.createdAt.toISOString(), detail: b.detail })),
    recent: recent.map((e) => ({ id: e.id, event: e.event, email: e.email, occurred_at: iso(e.occurredAt), created_at: e.createdAt.toISOString() })),
  };
}

// ---------------------------------------------------------------------------
// Admin writes (one transaction each, audit row included where the old
// code wrote one).
// ---------------------------------------------------------------------------

export async function createCampaignPg(adminId: string, v: CampaignInput): Promise<{ id: string }> {
  return getDb().transaction(async (tx) => {
    await requireOutreachAdminTx(tx, adminId);
    if (v.site_ids.length > 0) {
      const approved = await tx.select({ id: sites.id }).from(sites)
        .where(and(inArray(sites.id, v.site_ids), eq(sites.status, "approved")));
      if (approved.length !== v.site_ids.length) {
        throw new OutreachError("One of the chosen listings is not an approved site.", 400, "site_ids");
      }
    }
    const [row] = await tx.insert(outreachCampaigns).values({
      name: v.name, sequenceId: v.sequence_id, sequenceName: v.sequence_name, stepId: v.step_id,
      dailyCap: v.daily_cap, filterTag: v.filter_tag, filterCountry: v.filter_country,
      filterSource: v.filter_source, siteIds: v.site_ids, status: "paused", createdBy: adminId,
    }).returning({ id: outreachCampaigns.id });
    await logOutreachAdminTx(tx, adminId, "outreach_campaign_created", "outreach_campaigns", row.id, { daily_cap: v.daily_cap });
    return { id: row.id };
  });
}

export async function patchCampaignPg(adminId: string, id: string, v: CampaignPatch): Promise<void> {
  await getDb().transaction(async (tx) => {
    await requireOutreachAdminTx(tx, adminId);
    const set: Partial<typeof outreachCampaigns.$inferInsert> = { updatedAt: new Date() };
    if (v.name !== undefined) set.name = v.name;
    if (v.daily_cap !== undefined) set.dailyCap = v.daily_cap;
    if (v.status !== undefined) {
      set.status = v.status;
      // Resuming clears the old reason; a manual pause records its own.
      set.pauseReason = v.status === "active" ? null : "Paused by an admin";
    }
    const rows = await tx.update(outreachCampaigns).set(set).where(eq(outreachCampaigns.id, id)).returning({ id: outreachCampaigns.id });
    if (rows.length === 0) throw new OutreachError("Not found.", 404);
    await logOutreachAdminTx(tx, adminId, "outreach_campaign_updated", "outreach_campaigns", id, v as Record<string, unknown>);
  });
}

/** A campaign that already handed contacts to Saleshandy cannot be deleted (the history is kept). */
export async function deleteCampaignPg(adminId: string, id: string): Promise<void> {
  await getDb().transaction(async (tx) => {
    await requireOutreachAdminTx(tx, adminId);
    const [campaign] = await tx.select({ id: outreachCampaigns.id }).from(outreachCampaigns)
      .where(eq(outreachCampaigns.id, id)).for("update");
    if (!campaign) throw new OutreachError("Not found.", 404);
    const [sent] = await tx.select({ n: count() }).from(outreachSends)
      .where(and(eq(outreachSends.campaignId, id), sql`${outreachSends.pushedAt} is not null`));
    if ((sent?.n ?? 0) > 0) {
      throw new OutreachError("This campaign has already sent contacts to Saleshandy, so it is kept for the history. Pause it instead.", 409);
    }
    await tx.delete(outreachCampaigns).where(eq(outreachCampaigns.id, id));
  });
}

/** Validated against the locked current row, so a final status that landed a moment ago still blocks the edit. */
export async function patchContactPg(adminId: string, id: string, body: Record<string, unknown>): Promise<void> {
  await getDb().transaction(async (tx) => {
    await requireOutreachAdminTx(tx, adminId);
    const [current] = await tx.select({ id: outreachContacts.id, status: outreachContacts.status })
      .from(outreachContacts).where(eq(outreachContacts.id, id)).for("update");
    if (!current) throw new OutreachError("Not found.", 404);
    const v = validateContactPatch(body, current.status);
    if (!v.ok) throw new OutreachError(v.message, 400, v.field);
    const now = new Date();
    const set: Partial<typeof outreachContacts.$inferInsert> = { updatedAt: now };
    if (v.value.full_name !== undefined) set.fullName = v.value.full_name;
    if (v.value.company !== undefined) set.company = v.value.company;
    if (v.value.website !== undefined) set.website = v.value.website;
    if (v.value.tags !== undefined) set.tags = v.value.tags;
    if (v.value.notes !== undefined) set.notes = v.value.notes;
    if (v.value.status) {
      set.status = v.value.status;
      set.statusChangedAt = now;
      // Putting someone on hold by hand records why; any other status clears the reason.
      set.holdReason = v.value.status === "held" ? "manual" : null;
    }
    await tx.update(outreachContacts).set(set).where(eq(outreachContacts.id, id));
  });
}

export async function deleteContactPg(adminId: string, id: string): Promise<void> {
  await getDb().transaction(async (tx) => {
    await requireOutreachAdminTx(tx, adminId);
    const rows = await tx.delete(outreachContacts).where(eq(outreachContacts.id, id)).returning({ id: outreachContacts.id });
    if (rows.length === 0) throw new OutreachError("Not found.", 404);
    await logOutreachAdminTx(tx, adminId, "outreach_contact_deleted", "outreach_contacts", id, {});
  });
}

/**
 * Bulk decision on one held group. The suppression trigger still refuses
 * anyone on the do-not-email list, so a release counts only the rows that
 * really came out active (RETURNING sees the trigger's final status).
 */
export async function bulkHeldPg(adminId: string, action: "release_held" | "block_held", reason: HoldReason): Promise<number> {
  return getDb().transaction(async (tx) => {
    await requireOutreachAdminTx(tx, adminId);
    const now = new Date();
    const rows = await tx.update(outreachContacts)
      .set({ status: action === "release_held" ? "active" : "blocked", holdReason: null, statusChangedAt: now, updatedAt: now })
      .where(and(eq(outreachContacts.status, "held"), eq(outreachContacts.holdReason, reason)))
      .returning({ id: outreachContacts.id, status: outreachContacts.status });
    const changed = action === "release_held" ? rows.filter((r) => r.status === "active").length : rows.length;
    await logOutreachAdminTx(
      tx, adminId, action === "release_held" ? "outreach_release_held" : "outreach_block_held",
      "outreach_contacts", null, action === "release_held" ? { reason, released: changed } : { reason, blocked: changed }
    );
    return changed;
  });
}

/**
 * One import, one transaction: the import row, every contact chunk
 * (duplicates skipped on the email unique constraint, never overwritten),
 * the corrected added count and the audit row. A failure rolls the whole
 * import back instead of leaving the old half-imported state; running it
 * again is still safe.
 */
export async function importContactsPg(
  adminId: string,
  input: { fileName: string | null; source: ContactSource; tags: string[]; plan: ImportPlan }
): Promise<number> {
  const { plan } = input;
  return getDb().transaction(async (tx) => {
    await requireOutreachAdminTx(tx, adminId);
    const [imp] = await tx.insert(outreachImports).values({
      createdBy: adminId, fileName: input.fileName, source: input.source,
      totalRows: plan.counts.rows, added: plan.counts.toAdd, held: plan.counts.held,
      invalid: plan.counts.invalid, duplicates: plan.counts.duplicateInFile + plan.counts.alreadyExisting,
      suppressed: plan.counts.suppressed, tags: input.tags,
    }).returning({ id: outreachImports.id });
    let inserted = 0;
    for (const group of chunk(plan.contacts, 500)) {
      const rows = await tx.insert(outreachContacts).values(group.map((c) => ({
        email: c.email, emailDomain: c.email_domain, fullName: c.full_name, company: c.company,
        website: c.website, country: c.country, countrySource: c.country_source, source: c.source,
        status: c.status, holdReason: c.hold_reason, isRole: c.is_role, tags: c.tags, notes: c.notes,
        importId: imp.id, createdBy: adminId,
      }))).onConflictDoNothing().returning({ id: outreachContacts.id });
      inserted += rows.length;
    }
    if (inserted !== plan.counts.toAdd) {
      await tx.update(outreachImports).set({ added: inserted }).where(eq(outreachImports.id, imp.id));
    }
    await logOutreachAdminTx(tx, adminId, "outreach_import", "outreach_imports", imp.id, {
      source: input.source, added: inserted, held: plan.counts.held, rows: plan.counts.rows,
    });
    return inserted;
  });
}

export async function addSuppressionsPg(adminId: string, emails: string[], note: string | null, invalid: number): Promise<number> {
  return getDb().transaction(async (tx) => {
    await requireOutreachAdminTx(tx, adminId);
    let added = 0;
    for (const group of chunk(emails, 500)) {
      const rows = await tx.insert(outreachSuppressions)
        .values(group.map((email) => ({ email, reason: "manual", note, createdBy: adminId })))
        .onConflictDoNothing().returning({ id: outreachSuppressions.id });
      added += rows.length;
    }
    await logOutreachAdminTx(tx, adminId, "outreach_suppress_added", "outreach_suppressions", null, { added, invalid });
    return added;
  });
}

/** Only "manual" entries can be removed. Unsubscribes, bounces and complaints are permanent. */
export async function removeSuppressionPg(adminId: string, id: string): Promise<void> {
  await getDb().transaction(async (tx) => {
    await requireOutreachAdminTx(tx, adminId);
    const rows = await tx.delete(outreachSuppressions)
      .where(and(eq(outreachSuppressions.id, id), eq(outreachSuppressions.reason, "manual")))
      .returning({ id: outreachSuppressions.id });
    if (rows.length === 0) throw new OutreachError("Only manual entries can be removed.", 404);
    await logOutreachAdminTx(tx, adminId, "outreach_suppress_removed", "outreach_suppressions", id, {});
  });
}

export async function saveSenderSettingsPg(adminId: string, value: { name: string; address: string }): Promise<void> {
  await getDb().transaction(async (tx) => {
    await requireOutreachAdminTx(tx, adminId);
    const now = new Date();
    await upsertSettingTx(tx, adminId, OUTREACH_SENDER_NAME_KEY, value.name, now);
    await upsertSettingTx(tx, adminId, OUTREACH_SENDER_ADDRESS_KEY, value.address, now);
  });
}

export async function saveReplySettingsPg(adminId: string, notify: boolean, template: string): Promise<void> {
  await getDb().transaction(async (tx) => {
    await requireOutreachAdminTx(tx, adminId);
    const now = new Date();
    await upsertSettingTx(tx, adminId, OUTREACH_NOTIFY_KEY, notify, now);
    await upsertSettingTx(tx, adminId, OUTREACH_INBOX_LINK_KEY, template, now);
  });
}

export async function patchTicketPg(adminId: string, id: string, v: TicketPatch): Promise<void> {
  await getDb().transaction(async (tx) => {
    await requireOutreachAdminTx(tx, adminId);
    const [ticket] = await tx.select({ id: outreachTickets.id }).from(outreachTickets)
      .where(eq(outreachTickets.id, id)).for("update");
    if (!ticket) throw new OutreachError("Not found.", 404);
    const now = new Date();
    if (v.status) {
      await tx.update(outreachTickets)
        .set({ status: v.status, closedAt: v.status === "closed" ? now : null, updatedAt: now })
        .where(eq(outreachTickets.id, id));
    }
    if (v.note) {
      await tx.insert(outreachTicketMessages).values({ ticketId: id, kind: "note", body: v.note, createdBy: adminId });
      await tx.update(outreachTickets).set({ updatedAt: now }).where(eq(outreachTickets.id, id));
    }
  });
}

/** "Do not email this person again": suppression + closed ticket + audit row, atomically. */
export async function stopTicketPg(adminId: string, id: string): Promise<void> {
  await getDb().transaction(async (tx) => {
    await requireOutreachAdminTx(tx, adminId);
    const [ticket] = await tx.select({ id: outreachTickets.id, email: outreachTickets.email })
      .from(outreachTickets).where(eq(outreachTickets.id, id)).for("update");
    if (!ticket) throw new OutreachError("Not found.", 404);
    await tx.insert(outreachSuppressions)
      .values({ email: ticket.email, reason: "manual", note: "asked to stop (reply ticket)", createdBy: adminId })
      .onConflictDoNothing();
    const now = new Date();
    await tx.update(outreachTickets).set({ status: "closed", closedAt: now, updatedAt: now }).where(eq(outreachTickets.id, id));
    await logOutreachAdminTx(tx, adminId, "outreach_ticket_stop", "outreach_tickets", id, {});
  });
}

// ---------------------------------------------------------------------------
// Public unsubscribe (signed token verified by the caller). Only the email
// of the one contact the token names is ever read.
// ---------------------------------------------------------------------------

export async function contactEmailByIdPg(id: string): Promise<string | null> {
  if (!isOutreachUuid(id)) return null;
  const [row] = await getDb().select({ email: outreachContacts.email }).from(outreachContacts)
    .where(eq(outreachContacts.id, id)).limit(1);
  return row?.email ?? null;
}

/** Idempotent: a repeat unsubscribe is a no-op on the email unique constraint. */
export async function addUnsubscribeSuppressionPg(email: string): Promise<void> {
  await getDb().insert(outreachSuppressions).values({ email, reason: "unsubscribe", note: null }).onConflictDoNothing();
}
