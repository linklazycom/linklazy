import { and, asc, count, eq, gte, inArray, lt, or, sql } from "drizzle-orm";
import { getDb, getPool } from "@/lib/db/client";
import { outreachCampaigns, outreachContacts, outreachSends, sites } from "@/lib/db/schema";
import { getBdtPerUsd } from "@/lib/exchange-rate";
import { sanitizeError } from "@/lib/task-utils";
import { assignListings, BOUNCE_MIN_SAMPLE, buildListingFields, planPushQuota, shouldAutoPause, type ListingSite } from "@/lib/outreach/campaign";
import { buildImportPayload, parseImportResponse, type PushRow } from "@/lib/outreach/saleshandy";
import { decryptApiKey, loadConnection, shRequest } from "@/lib/outreach/saleshandy-server";
import { getSenderIdentity, isPushEnabled, startOfUtcDay, chunk } from "@/lib/outreach/server";
import { senderIsComplete } from "@/lib/outreach/sender";
import { isEncryptionConfigured } from "@/lib/api-providers";

/**
 * The daily hand-over to Saleshandy (Batch 16B-2; AdminBolt PG in Batch
 * E3). For each ACTIVE campaign it picks the next eligible contacts
 * (active, not on the do-not-email list, never given to this campaign,
 * never someone who replied), within the campaign's daily limit and the
 * global ceiling, records them first (so two runs can never hand over the
 * same person twice), then sends them to Saleshandy's import. Saleshandy
 * does the actual emailing from the mailboxes you connected there.
 *
 * Signature unchanged, so the Batch F cron route
 * (app/api/cron/outreach-push) and the manual "Send now" route call it
 * exactly as before. A PG advisory lock makes a manual push and a cron
 * push mutually exclusive (the old code could interleave them and break
 * the daily ceiling); the pick-and-claim step is one transaction, and
 * the (campaign, contact) unique constraint remains the backstop. The
 * provider key is decrypted in memory only and never logged.
 */
export interface CampaignResult {
  campaignId: string;
  name: string;
  pushed: number;
  failed: number;
  note: string | null;
}

export type PushRun = { ok: true; results: CampaignResult[] } | { ok: false; error: string };

const CHUNK = 50;
const MAX_ATTEMPTS = 3;
const SENT_LIKE = ["sent", "finished", "replied", "unsubscribed", "bounced"];
const PUSH_LOCK_KEY = "linklazy:outreach-push";

interface CampaignRow {
  id: string;
  name: string;
  step_id: string;
  daily_cap: number;
  site_ids: string[];
  next_site_index: number;
}

export async function runOutreachPush(opts: { campaignId?: string } = {}): Promise<PushRun> {
  const client = await getPool().connect();
  try {
    const lock = await client.query("select pg_try_advisory_lock(hashtext($1)) as locked", [PUSH_LOCK_KEY]);
    if (!lock.rows[0]?.locked) return { ok: false, error: "A push is already running. Try again in a moment." };
    try {
      return await runOutreachPushLocked(opts);
    } finally {
      await client.query("select pg_advisory_unlock(hashtext($1))", [PUSH_LOCK_KEY]).catch(() => undefined);
    }
  } finally {
    client.release();
  }
}

async function runOutreachPushLocked(opts: { campaignId?: string }): Promise<PushRun> {
  const db = getDb();

  if (!(await isPushEnabled())) return { ok: false, error: "Sending is switched off. Turn it on in Outreach > Overview first." };
  if (!senderIsComplete(await getSenderIdentity())) return { ok: false, error: "Save your sender name and postal address first (Outreach > Overview)." };
  if (!isEncryptionConfigured()) return { ok: false, error: "PROVIDER_KEY_ENCRYPTION_SECRET is not set." };
  const conn = await loadConnection();
  const apiKey = conn ? decryptApiKey(conn) : null;
  if (!conn || !apiKey) return { ok: false, error: "Connect Saleshandy first (Outreach > Saleshandy)." };
  if (!conn.field_map?.email) return { ok: false, error: "Save the Saleshandy field ids first (Outreach > Saleshandy)." };

  let campaigns: CampaignRow[];
  try {
    const conds = [eq(outreachCampaigns.status, "active")];
    if (opts.campaignId) conds.push(eq(outreachCampaigns.id, opts.campaignId));
    const rows = await db
      .select({
        id: outreachCampaigns.id, name: outreachCampaigns.name, stepId: outreachCampaigns.stepId,
        dailyCap: outreachCampaigns.dailyCap, siteIds: outreachCampaigns.siteIds,
        nextSiteIndex: outreachCampaigns.nextSiteIndex,
      })
      .from(outreachCampaigns).where(and(...conds)).orderBy(asc(outreachCampaigns.createdAt));
    campaigns = rows.map((c) => ({ id: c.id, name: c.name, step_id: c.stepId, daily_cap: c.dailyCap, site_ids: c.siteIds, next_site_index: c.nextSiteIndex }));
  } catch {
    return { ok: false, error: "Could not load campaigns." };
  }
  if (campaigns.length === 0) return { ok: false, error: opts.campaignId ? "That campaign is not active." : "No active campaigns." };

  const today = new Date(startOfUtcDay());
  const [allTodayRow] = await db.select({ n: count() }).from(outreachSends).where(gte(outreachSends.pushedAt, today));
  let allToday = allTodayRow?.n ?? 0;
  const bdtPerUsd = await getBdtPerUsd();
  const siteUrl = (process.env.NEXT_PUBLIC_SITE_URL ?? "https://linklazy.com").replace(/\/+$/, "");
  const results: CampaignResult[] = [];

  for (const c of campaigns) {
    const result: CampaignResult = { campaignId: c.id, name: c.name, pushed: 0, failed: 0, note: null };
    results.push(result);
    try {
      // 1. Safety: pause automatically when too many recent emails bounced.
      const since = new Date(Date.now() - 14 * 86_400_000);
      const [sentRow, bouncedRow] = await Promise.all([
        db.select({ n: count() }).from(outreachSends)
          .where(and(eq(outreachSends.campaignId, c.id), inArray(outreachSends.status, SENT_LIKE), gte(outreachSends.pushedAt, since))),
        db.select({ n: count() }).from(outreachSends)
          .where(and(eq(outreachSends.campaignId, c.id), eq(outreachSends.status, "bounced"), gte(outreachSends.pushedAt, since))),
      ]);
      const sentCount = sentRow[0]?.n ?? 0;
      const pause = shouldAutoPause(sentCount, bouncedRow[0]?.n ?? 0);
      if (pause.pause) {
        const reason = `Auto-paused: ${(pause.rate * 100).toFixed(1)}% of the last ${sentCount} emails bounced (limit 3%, judged from ${BOUNCE_MIN_SAMPLE} sent). Check the list quality, then resume.`;
        await db.update(outreachCampaigns).set({ status: "paused", pauseReason: reason, updatedAt: new Date() }).where(eq(outreachCampaigns.id, c.id));
        result.note = reason;
        continue;
      }

      // 2. Today's quota.
      const [todayRow] = await db.select({ n: count() }).from(outreachSends)
        .where(and(eq(outreachSends.campaignId, c.id), gte(outreachSends.pushedAt, today)));
      const quota = planPushQuota({ dailyCap: c.daily_cap, campaignToday: todayRow?.n ?? 0, allToday });
      if (quota <= 0) {
        result.note = "Daily limit already reached.";
        continue;
      }

      // 3. Earlier failures first (a few attempts at most), then new
      // contacts -- picked and claimed in one transaction, so the rows
      // exist before anything is handed to Saleshandy.
      type Target = { sendId: string; contactId: string; siteId: string | null; attempts: number };
      const claimedRun = await db.transaction(async (tx) => {
        const retryRows = await tx
          .select({ id: outreachSends.id, contactId: outreachSends.contactId, siteId: outreachSends.siteId, attempts: outreachSends.attempts })
          .from(outreachSends)
          .where(and(
            eq(outreachSends.campaignId, c.id),
            // Failed hand-overs, and rows recorded but never sent (a run that was cut off): tried again, a few times at most.
            or(
              eq(outreachSends.status, "push_failed"),
              and(eq(outreachSends.status, "queued"), lt(outreachSends.createdAt, new Date(Date.now() - 3_600_000)))
            ),
            lt(outreachSends.attempts, MAX_ATTEMPTS)
          ))
          .orderBy(asc(outreachSends.createdAt))
          .limit(quota);
        const targets: Target[] = retryRows.map((r) => ({ sendId: r.id, contactId: r.contactId, siteId: r.siteId ?? null, attempts: r.attempts }));
        let nextIndex = c.next_site_index;
        const fresh = quota - retryRows.length;
        if (fresh > 0) {
          // outreach_next_contacts (SQL 052) verbatim: campaign
          // filters, active only, not suppressed, not already given to
          // this campaign, never someone who replied; oldest first;
          // limit clamped to 0..500 in SQL as well as by the quota.
          const picked = await tx.execute(sql`
            select ct.id
            from public.outreach_campaigns k
            join public.outreach_contacts ct on ct.status = 'active'
            where k.id = ${c.id}::uuid
              and (k.filter_tag is null or k.filter_tag = any (ct.tags))
              and (k.filter_country is null or ct.country = k.filter_country)
              and (k.filter_source is null or ct.source = k.filter_source)
              and not exists (select 1 from public.outreach_suppressions s where s.email = ct.email)
              and not exists (select 1 from public.outreach_sends x where x.campaign_id = k.id and x.contact_id = ct.id)
              and not exists (select 1 from public.outreach_tickets t where t.contact_id = ct.id)
            order by ct.created_at asc, ct.id asc
            limit greatest(0, least(coalesce(${fresh}::integer, 0), 500))`);
          const contacts = picked.rows as { id: string }[];
          if (contacts.length > 0) {
            const { assigned, nextIndex: ni } = assignListings(contacts.length, c.site_ids, c.next_site_index);
            nextIndex = ni;
            const claimed = await tx.insert(outreachSends)
              .values(contacts.map((ct, i) => ({ campaignId: c.id, contactId: ct.id, siteId: assigned[i], status: "queued", attempts: 0 })))
              .onConflictDoNothing()
              .returning({ id: outreachSends.id, contactId: outreachSends.contactId, siteId: outreachSends.siteId });
            for (const r of claimed) targets.push({ sendId: r.id, contactId: r.contactId, siteId: r.siteId ?? null, attempts: 0 });
          }
        }
        return { targets, nextIndex };
      });
      const targets = claimedRun.targets;
      const nextIndex = claimedRun.nextIndex;
      if (targets.length === 0) {
        result.note = "No eligible contacts left for this campaign.";
        continue;
      }

      // 4. Details for the email: contacts and listings.
      const contactIds = targets.map((t) => t.contactId);
      const contactRows = await db
        .select({ id: outreachContacts.id, email: outreachContacts.email, fullName: outreachContacts.fullName, company: outreachContacts.company, website: outreachContacts.website })
        .from(outreachContacts).where(inArray(outreachContacts.id, contactIds));
      const contactById = new Map(contactRows.map((r) => [r.id, r]));
      const siteIds = [...new Set(targets.map((t) => t.siteId).filter((s): s is string => !!s))];
      const siteById = new Map<string, ListingSite>();
      if (siteIds.length > 0) {
        const siteRows = await db
          .select({ id: sites.id, domain: sites.domain, niche: sites.niche, da: sites.da, dr: sites.dr, organicTraffic: sites.organicTraffic, priceAmount: sites.priceAmount })
          .from(sites).where(and(inArray(sites.id, siteIds), eq(sites.status, "approved")));
        for (const s of siteRows) {
          siteById.set(s.id, { domain: s.domain ?? "", niche: s.niche, da: s.da, dr: s.dr, organic_traffic: s.organicTraffic, price_amount: s.priceAmount });
        }
      }

      // 5. Hand over in small groups.
      let abort: string | null = null;
      for (const group of chunk(targets, CHUNK)) {
        const ids = group.map((g) => g.sendId);
        if (abort) {
          // Not attempted at all: no attempt is counted, so they are tried again next time.
          await db.update(outreachSends).set({ status: "push_failed", error: abort.slice(0, 500) }).where(inArray(outreachSends.id, ids));
          result.failed += group.length;
          continue;
        }
        const rows: PushRow[] = [];
        for (const t of group) {
          const ct = contactById.get(t.contactId);
          if (!ct) continue;
          const [first, ...rest] = String(ct.fullName ?? "").trim().split(/\s+/);
          const site = t.siteId ? siteById.get(t.siteId) : undefined;
          const listing = site ? buildListingFields(site, { bdtPerUsd, siteUrl }) : null;
          rows.push({ email: ct.email, firstName: first || null, lastName: rest.join(" ") || null, company: ct.company ?? null, website: ct.website ?? null, ...(listing ?? {}) });
        }
        let ok = false;
        let ref: string | null = null;
        let message = "";
        try {
          const res = await shRequest(apiKey, "/prospects/import", { method: "POST", body: buildImportPayload({ stepId: c.step_id, rows, fieldMap: conn.field_map }) });
          const parsed = parseImportResponse(res.status, res.json);
          ok = parsed.ok;
          ref = parsed.requestRef;
          message = parsed.message;
          if (res.status === 401 || res.status === 403) abort = "Saleshandy rejected the API key.";
        } catch (err) {
          message = sanitizeError(err, 200);
        }
        // Rows with the same number of earlier attempts are updated together (usually one update per group).
        const byAttempts = new Map<number, string[]>();
        for (const t of group) byAttempts.set(t.attempts, [...(byAttempts.get(t.attempts) ?? []), t.sendId]);
        const now = new Date();
        await db.transaction(async (tx) => {
          for (const [attempts, sendIds] of byAttempts) {
            await tx.update(outreachSends)
              .set(ok ? { status: "pushed", pushedAt: now, requestRef: ref, error: null, attempts: attempts + 1 } : { status: "push_failed", error: message.slice(0, 500), attempts: attempts + 1 })
              .where(inArray(outreachSends.id, sendIds));
          }
        });
        if (ok) {
          result.pushed += group.length;
          allToday += group.length;
        } else {
          result.failed += group.length;
          result.note = message.slice(0, 200);
        }
      }

      await db.update(outreachCampaigns)
        .set({ nextSiteIndex: nextIndex, lastPushAt: new Date(), lastPushSummary: { pushed: result.pushed, failed: result.failed, note: result.note }, updatedAt: new Date() })
        .where(eq(outreachCampaigns.id, c.id));
    } catch (err) {
      result.note = sanitizeError(err, 200);
    }
  }
  return { ok: true, results };
}
