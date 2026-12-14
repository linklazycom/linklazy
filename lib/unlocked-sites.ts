import { and, eq, gt, inArray, isNull, ne, or, type SQL } from "drizzle-orm";
import { getDb } from "@/lib/db/client";
import { creditsLedger, siteUnlocks } from "@/lib/db/schema";

/**
 * A buyer can unlock a site's full details two ways:
 *  1. "quota" — spend one of their plan's included views (credits_ledger,
 *     type "unlock_spend"). Only available to buyers an admin has manually
 *     granted a plan with a view quota (see /admin/users) — there's no
 *     self-serve subscription checkout yet.
 *  2. "wallet" — pay per view from their wallet balance (site_unlocks),
 *     available on any listing the seller has enabled pay-per-view for.
 *     These unlocks can expire (site.access_duration_days).
 *
 * Every place that needs "has this buyer already unlocked site X" (browse
 * list masking, detail pages) must check both, or wallet-unlocked sites
 * wrongly show as locked again on next visit.
 *
 * Batch G: AdminBolt PostgreSQL only, with the same active-unlock
 * definition as lib/db/queries/site-detail.ts — a wallet unlock counts
 * only while unexpired AND not reversed (the old Supabase read here
 * missed the reversed leg, though the sites_public view enforced it, so
 * a reversed unlock showed the "unlocked" label over a masked domain).
 * Both legs are scoped to the user in the query itself; there is no RLS
 * in front of these reads.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function unlockedSiteIds(userId: string, siteIds?: string[]): Promise<Set<string>> {
  const ids = new Set<string>();
  // A non-UUID id would make PostgreSQL reject the whole query; a broken
  // session simply has no unlocks.
  if (!UUID_RE.test(userId)) return ids;
  const scoped = siteIds
    ? [...new Set(siteIds.filter((id) => typeof id === "string" && UUID_RE.test(id)))]
    : null;
  if (scoped && !scoped.length) return ids;

  const walletConditions: SQL[] = [
    eq(siteUnlocks.buyerId, userId),
    ne(siteUnlocks.earningStatus, "reversed"),
  ];
  const unexpired = or(isNull(siteUnlocks.expiresAt), gt(siteUnlocks.expiresAt, new Date()));
  if (unexpired) walletConditions.push(unexpired);
  if (scoped) walletConditions.push(inArray(siteUnlocks.siteId, scoped));

  const quotaConditions: SQL[] = [
    eq(creditsLedger.userId, userId),
    eq(creditsLedger.type, "unlock_spend"),
  ];
  if (scoped) quotaConditions.push(inArray(creditsLedger.relatedSiteId, scoped));

  const db = getDb();
  const [walletUnlocks, quotaUnlocks] = await Promise.all([
    db
      .select({ siteId: siteUnlocks.siteId })
      .from(siteUnlocks)
      .where(and(...walletConditions)),
    db
      .select({ siteId: creditsLedger.relatedSiteId })
      .from(creditsLedger)
      .where(and(...quotaConditions)),
  ]);

  for (const r of walletUnlocks) ids.add(r.siteId);
  for (const r of quotaUnlocks) if (r.siteId) ids.add(r.siteId);
  return ids;
}

/**
 * Every site this user has actively unlocked.
 *
 * Compatibility: the pre-migration signature took a legacy database
 * client first (`getUnlockedSiteIds(client, userId)`). That argument is
 * ignored — the data always comes from PostgreSQL — so any caller that
 * still passes it keeps compiling; new code calls `getUnlockedSiteIds(userId)`.
 */
export async function getUnlockedSiteIds(userId: string): Promise<Set<string>>;
export async function getUnlockedSiteIds(
  legacyClient: unknown,
  userId: string,
): Promise<Set<string>>;
export async function getUnlockedSiteIds(
  clientOrUserId: unknown,
  maybeUserId?: string,
): Promise<Set<string>> {
  const userId = typeof clientOrUserId === "string" ? clientOrUserId : (maybeUserId ?? "");
  return unlockedSiteIds(userId);
}

/**
 * The same check scoped to one page of listings, so a browse/profile
 * render never loads a buyer's whole unlock history.
 */
export async function getUnlockedSiteIdsForSites(
  userId: string,
  siteIds: string[],
): Promise<Set<string>> {
  return unlockedSiteIds(userId, siteIds);
}
