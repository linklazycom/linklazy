import { and, asc, desc, eq, gt, isNotNull, sql } from "drizzle-orm";
import { fetchDomainRating } from "@/lib/ahrefs";
import { checkBacklink, orderVerdict } from "@/lib/backlinks/check";
import { sendEmail } from "@/lib/email";
import { getAuthUserEmailPg } from "./admin-users";
import { getDb } from "./client";
import {
  cronRuns,
  messages,
  orders,
  profiles,
  savedSearches,
  sites,
  watchlists,
} from "./schema";

/**
 * Cron jobs on AdminBolt PG (migration Batch 9B).
 *
 * Each function mirrors one app/api/cron/* route's Supabase logic
 * (same batch sizes, same email copy, same response counters). Routes
 * lazy-import this module only when DB_WRITES=on — the same gate the
 * Batch 8 release-ppv-earnings cron already uses, since every cron
 * either writes or sends email as a side effect — and otherwise run
 * their existing Supabase path unchanged (the fallback). No fallback
 * on PG error: re-running a half-finished job against Supabase could
 * double-send email or split state.
 *
 * User email addresses come from the better-auth "user" table
 * (getAuthUserEmailPg), replacing auth.admin.getUserById.
 *
 * NOT here: outreach-push and run-tasks delegate to whole subsystems
 * (lib/outreach/*, lib/tasks.ts + backlink/domain handlers) whose own
 * Supabase access is a separate migration slice; ping-search-engines
 * has no DB access. cron_runs bookkeeping for every route is in
 * recordCronRunPg below, wired from lib/cron-track.ts.
 */

const siteUrl = () => process.env.NEXT_PUBLIC_SITE_URL ?? "http://localhost:3000";

/** lib/cron-track.ts bookkeeping row (cron_runs upsert by name). */
export async function recordCronRunPg(input: {
  name: string;
  startedAt: Date;
  finishedAt: Date;
  ok: boolean;
  httpStatus: number;
  durationMs: number;
}): Promise<void> {
  const values = {
    name: input.name,
    lastStartedAt: input.startedAt,
    lastFinishedAt: input.finishedAt,
    lastStatus: input.ok ? "ok" : "failed",
    lastHttp: input.httpStatus,
    lastDurationMs: input.durationMs,
    ...(input.ok ? { lastOkAt: input.finishedAt } : {}),
  };
  await getDb()
    .insert(cronRuns)
    .values(values)
    .onConflictDoUpdate({ target: cronRuns.name, set: values });
}

/** cron/dr-refresh — weekly Ahrefs DR refresh, oldest-checked first. */
export async function drRefreshPg(): Promise<{ checked: number; ok: number; failed: number }> {
  const db = getDb();
  const rows = await db
    .select({ id: sites.id, domain: sites.domain })
    .from(sites)
    .where(eq(sites.status, "approved"))
    .orderBy(sql`${sites.drVerifiedAt} asc nulls first`)
    .limit(150);

  let ok = 0;
  let failed = 0;
  for (const site of rows) {
    const result = site.domain ? await fetchDomainRating(site.domain) : { ok: false, domainRating: null };
    if (result.ok && result.domainRating != null) {
      ok++;
      await db
        .update(sites)
        .set({ drVerified: result.domainRating, drVerifiedAt: new Date(), drCheckStatus: "ok" })
        .where(eq(sites.id, site.id));
    } else {
      failed++;
      await db.update(sites).set({ drCheckStatus: "failed" }).where(eq(sites.id, site.id));
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return { checked: rows.length, ok, failed };
}

/** cron/link-checker — daily proof_url re-check for accepted orders. */
export async function linkCheckerPg(): Promise<{
  checked: number; stillLive: number; wentDown: number; skipped: number; unverified: number;
}> {
  const db = getDb();
  const rows = await db
    .select({
      id: orders.id, proofUrl: orders.proofUrl, targetUrl: orders.targetUrl,
      buyerId: orders.buyerId, lastLinkCheckOk: orders.lastLinkCheckOk,
    })
    .from(orders)
    .where(and(eq(orders.status, "accepted"), isNotNull(orders.proofUrl)))
    .limit(200);

  let stillLive = 0;
  let wentDown = 0;
  let skipped = 0;
  let unverified = 0;

  for (const order of rows) {
    const outcome = await checkBacklink({ sourceUrl: order.proofUrl!, targetUrl: order.targetUrl });
    const verdict = orderVerdict(outcome);
    if (verdict === "skipped") { skipped++; continue; }
    if (verdict === "unverified") { unverified++; continue; }
    const isOk = verdict === "ok";

    await db
      .update(orders)
      .set({ lastLinkCheckAt: new Date(), lastLinkCheckOk: isOk })
      .where(eq(orders.id, order.id));

    if (isOk) {
      stillLive++;
    } else {
      wentDown++;
      if (order.lastLinkCheckOk !== false) {
        const email = await getAuthUserEmailPg(order.buyerId);
        if (email) {
          const escapeHtml = (s: string) =>
            s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
          await sendEmail({
            to: email,
            subject: "A backlink you ordered may have been removed",
            html: `
              <p>We checked <a href="${encodeURI(order.proofUrl!)}">${escapeHtml(order.proofUrl!)}</a> and couldn't
              find your link to ${escapeHtml(order.targetUrl)} anymore.</p>
              <p>This could be a temporary issue on the seller's site, or the link may have
              been removed. You can view the order and open a dispute if needed:</p>
              <p><a href="${siteUrl()}/dashboard/orders/${order.id}">View order</a></p>
            `,
          });
        }
      }
    }
  }
  return { checked: rows.length, stillLive, wentDown, skipped, unverified };
}

/**
 * cron/rollup-link-clicks — port of the rollup_link_clicks() SQL
 * function (supabase/sql/034): summarise whole days older than the
 * retention window into link_click_rollups, delete the raw rows,
 * return how many raw rows were rolled up. One transaction so a
 * failure cannot delete clicks that were not summarised.
 */
export async function rollupLinkClicksPg(keepDays: number): Promise<number> {
  return getDb().transaction(async (tx) => {
    await tx.execute(sql`
      insert into public.link_click_rollups (link_id, day, dim, key, clicks, uniques)
      select c.link_id,
             (c.clicked_at at time zone 'utc')::date,
             d.dim,
             d.key,
             count(*)::integer,
             count(distinct c.visitor_hash)::integer
        from public.link_clicks c
       cross join lateral (values
              ('total'::text,    'all'::text),
              ('source'::text,   c.source),
              ('country'::text,  coalesce(c.country, '??')),
              ('device'::text,   c.device),
              ('browser'::text,  c.browser),
              ('referrer'::text, coalesce(c.referrer_host, '(direct)'))
            ) as d(dim, key)
       where c.clicked_at < (date_trunc('day', now() at time zone 'utc')
              - make_interval(days => greatest(${keepDays}, 7))) at time zone 'utc'
       group by 1, 2, 3, 4
      on conflict (link_id, day, dim, key) do update
         set clicks  = public.link_click_rollups.clicks  + excluded.clicks,
             uniques = public.link_click_rollups.uniques + excluded.uniques
    `);
    const deleted = await tx.execute(sql`
      delete from public.link_clicks
       where clicked_at < (date_trunc('day', now() at time zone 'utc')
              - make_interval(days => greatest(${keepDays}, 7))) at time zone 'utc'
    `);
    return deleted.rowCount ?? 0;
  });
}

interface SearchFilters {
  niche?: string;
  da_min?: string;
  da_max?: string;
  price_max?: string;
  link_type?: string;
  exchange_only?: string;
}

interface CronSite {
  id: string;
  domain: string | null;
  niche: string;
  da: number | null;
  priceAmount: number | null;
  linkType: string;
  acceptsExchange: boolean;
  organicTraffic?: number | null;
}

function siteMatchesFilters(site: CronSite, filters: SearchFilters): boolean {
  if (filters.niche && !site.niche.toLowerCase().includes(filters.niche.toLowerCase())) return false;
  if (filters.da_min && (site.da ?? 0) < Number(filters.da_min)) return false;
  if (filters.da_max && (site.da ?? 0) > Number(filters.da_max)) return false;
  if (filters.price_max && (site.priceAmount ?? Infinity) > Number(filters.price_max)) return false;
  if (filters.link_type && site.linkType !== filters.link_type) return false;
  if (filters.exchange_only === "1" && !site.acceptsExchange) return false;
  return true;
}

const cronSiteColumns = {
  id: sites.id, domain: sites.domain, niche: sites.niche, da: sites.da,
  priceAmount: sites.priceAmount, linkType: sites.linkType,
  acceptsExchange: sites.acceptsExchange, organicTraffic: sites.organicTraffic,
};

async function profileNamePg(userId: string): Promise<string | null> {
  const [row] = await getDb()
    .select({ fullName: profiles.fullName })
    .from(profiles)
    .where(eq(profiles.id, userId))
    .limit(1);
  return row?.fullName ?? null;
}

/** cron/search-alerts — saved-search matches + watchlist price drops. */
export async function searchAlertsPg(flags: { searchesOn: boolean; watchlistOn: boolean }) {
  const db = getDb();
  const searches = flags.searchesOn
    ? await db
        .select({
          id: savedSearches.id, userId: savedSearches.userId, name: savedSearches.name,
          filters: savedSearches.filters, lastNotifiedAt: savedSearches.lastNotifiedAt,
        })
        .from(savedSearches)
        .where(eq(savedSearches.emailAlerts, true))
    : [];

  let notified = 0;
  for (const search of searches) {
    const since = search.lastNotifiedAt ?? new Date(Date.now() - 24 * 3600 * 1000);
    const newSites = await db
      .select(cronSiteColumns)
      .from(sites)
      .where(and(eq(sites.status, "approved"), gt(sites.createdAt, since)));
    const matches = newSites.filter((s) =>
      siteMatchesFilters(s, search.filters as SearchFilters)
    );
    if (!matches.length) continue;

    const [fullName, email] = await Promise.all([
      profileNamePg(search.userId),
      getAuthUserEmailPg(search.userId),
    ]);
    if (!email) continue;

    const listHtml = matches
      .map(
        (m) =>
          `<li><a href="${siteUrl()}/dashboard/browse/${m.id}">${m.domain}</a> — ${m.niche}${
            m.da != null ? `, DA ${m.da}` : ""
          }</li>`
      )
      .join("");

    const result = await sendEmail({
      to: email,
      subject: `${matches.length} new site${matches.length > 1 ? "s" : ""} match "${search.name || "your saved search"}"`,
      html: `
        <p>Hi ${fullName ?? "there"},</p>
        <p>New listings matching your saved search on LinkLazy:</p>
        <ul>${listHtml}</ul>
        <p><a href="${siteUrl()}/dashboard/saved-searches">Manage your saved searches</a></p>
      `,
    });

    if (result.ok) {
      notified++;
      await db
        .update(savedSearches)
        .set({ lastNotifiedAt: new Date() })
        .where(eq(savedSearches.id, search.id));
    }
  }

  const priceDrops = flags.watchlistOn
    ? await checkPriceDropsPg()
    : { checked: 0, notified: 0, skipped: "watchlist switched off" };

  return {
    newListingAlerts: {
      checked: searches.length,
      notified,
      ...(flags.searchesOn ? {} : { skipped: "saved searches switched off" }),
    },
    priceDropAlerts: priceDrops,
  };
}

async function checkPriceDropsPg(): Promise<{ checked: number; notified: number }> {
  const db = getDb();
  const watched = await db
    .select({
      userId: watchlists.userId, siteId: watchlists.siteId,
      priceAtWatch: watchlists.priceAtWatch,
      domain: sites.domain, priceAmount: sites.priceAmount,
    })
    .from(watchlists)
    .leftJoin(sites, eq(watchlists.siteId, sites.id))
    .where(isNotNull(watchlists.priceAtWatch));

  let notified = 0;
  for (const entry of watched) {
    if (entry.priceAmount == null || entry.priceAtWatch == null) continue;
    if (entry.priceAmount >= entry.priceAtWatch) continue;

    const email = await getAuthUserEmailPg(entry.userId);
    if (!email) continue;

    const result = await sendEmail({
      to: email,
      subject: `Price drop: ${entry.domain} is now ৳${entry.priceAmount}`,
      html: `
        <p>A site on your watchlist dropped in price.</p>
        <p><a href="${siteUrl()}/dashboard/watchlist">${entry.domain}</a> is now
        ৳${entry.priceAmount} (was ৳${entry.priceAtWatch}).</p>
      `,
    });

    if (result.ok) {
      notified++;
      await db
        .update(watchlists)
        .set({ priceAtWatch: entry.priceAmount, lastPriceAlertAt: new Date() })
        .where(and(eq(watchlists.userId, entry.userId), eq(watchlists.siteId, entry.siteId)));
    }
  }
  return { checked: watched.length, notified };
}

/** cron/weekly-digest — one summary email per saved-search user. */
export async function weeklyDigestPg(): Promise<{ sent: number } | { usersChecked: number; sent: number }> {
  const db = getDb();
  const since = new Date();
  since.setDate(since.getDate() - 7);

  const newSites = await db
    .select(cronSiteColumns)
    .from(sites)
    .where(and(eq(sites.status, "approved"), gt(sites.createdAt, since)));
  const topOverall = [...newSites]
    .sort((a, b) => (b.organicTraffic ?? 0) - (a.organicTraffic ?? 0))
    .slice(0, 5);

  const searches = await db
    .select({ userId: savedSearches.userId, name: savedSearches.name, filters: savedSearches.filters })
    .from(savedSearches)
    .where(eq(savedSearches.emailAlerts, true));
  if (!searches.length) return { sent: 0 };

  const byUser = new Map<string, { names: string[]; filtersList: SearchFilters[] }>();
  for (const s of searches) {
    const entry = byUser.get(s.userId) ?? { names: [], filtersList: [] };
    entry.names.push(s.name || "Saved search");
    entry.filtersList.push(s.filters as SearchFilters);
    byUser.set(s.userId, entry);
  }

  let sent = 0;
  for (const [userId, { filtersList }] of byUser) {
    const personalMatches = newSites.filter((s) =>
      filtersList.some((f) => siteMatchesFilters(s, f))
    );
    const listToSend = personalMatches.length ? personalMatches.slice(0, 8) : topOverall;
    if (!listToSend.length) continue;

    const [fullName, email] = await Promise.all([
      profileNamePg(userId),
      getAuthUserEmailPg(userId),
    ]);
    if (!email) continue;

    const listHtml = listToSend
      .map(
        (s) =>
          `<li><a href="${siteUrl()}/dashboard/browse/${s.id}">${s.domain}</a> — ${s.niche}${
            s.da != null ? `, DA ${s.da}` : ""
          }</li>`
      )
      .join("");
    const heading = personalMatches.length
      ? "New listings matching your saved searches this week:"
      : "No new matches for your saved searches this week — here's what's trending instead:";

    const result = await sendEmail({
      to: email,
      subject: personalMatches.length
        ? `${personalMatches.length} new match${personalMatches.length > 1 ? "es" : ""} this week on LinkLazy`
        : "This week on LinkLazy",
      html: `
        <p>Hi ${fullName ?? "there"},</p>
        <p>${heading}</p>
        <ul>${listHtml}</ul>
        <p><a href="${siteUrl()}/dashboard/saved-searches">Manage your saved searches</a></p>
        <p style="color:#6B7280;font-size:12px;margin-top:16px;">
          You're getting this because you have an active saved search with
          email alerts on. Turn it off anytime from the link above.
        </p>
      `,
    });
    if (result.ok) sent++;
  }
  return { usersChecked: byUser.size, sent };
}

const FINISHED_STATUSES = ["accepted", "disputed", "refunded"];

/** cron/seller-metrics — weekly trust-badge recompute per seller. */
export async function sellerMetricsPg(): Promise<{ updated: number }> {
  const db = getDb();
  const sellers = await db
    .select({ id: profiles.id })
    .from(profiles)
    .where(eq(profiles.role, "seller"));

  let updated = 0;
  for (const seller of sellers) {
    const sellerOrders = await db
      .select({ id: orders.id, status: orders.status, createdAt: orders.createdAt })
      .from(orders)
      .where(eq(orders.sellerId, seller.id))
      .orderBy(desc(orders.createdAt))
      .limit(50);
    if (!sellerOrders.length) continue;

    const finished = sellerOrders.filter((o) => FINISHED_STATUSES.includes(o.status));
    const completed = finished.filter((o) => o.status === "accepted");
    const disputed = finished.filter((o) => o.status === "disputed");
    const completionRate = finished.length ? completed.length / finished.length : null;
    const disputeRate = finished.length ? disputed.length / finished.length : null;

    const responseTimes: number[] = [];
    for (const order of sellerOrders) {
      const [firstMsg] = await db
        .select({ createdAt: messages.createdAt })
        .from(messages)
        .where(and(eq(messages.orderId, order.id), eq(messages.senderId, seller.id)))
        .orderBy(asc(messages.createdAt))
        .limit(1);
      if (firstMsg) {
        const hours = (firstMsg.createdAt.getTime() - order.createdAt.getTime()) / 3_600_000;
        if (hours >= 0) responseTimes.push(hours);
      }
    }
    const avgResponseHours = responseTimes.length
      ? responseTimes.reduce((sum, h) => sum + h, 0) / responseTimes.length
      : null;

    await db
      .update(profiles)
      .set({
        // numeric columns take strings in drizzle-pg.
        completionRate: completionRate?.toString() ?? null,
        avgResponseHours: avgResponseHours?.toString() ?? null,
        disputeRate: disputeRate?.toString() ?? null,
        completedOrderCount: completed.length,
        metricsUpdatedAt: new Date(),
      })
      .where(eq(profiles.id, seller.id));
    updated++;
  }
  return { updated };
}
