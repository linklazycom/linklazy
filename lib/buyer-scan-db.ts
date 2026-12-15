import { and, count, desc, eq, gt, gte, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { getDb } from "@/lib/db/client";
import { maskDomain } from "@/lib/db/queries/public";
import { listingCategoriesForNiche } from "@/lib/niches";
import {
  buyerSiteScans,
  creditsLedger,
  notifications,
  orders,
  sites,
  siteSettings,
  siteUnlocks,
} from "@/lib/db/schema";

/**
 * Buyer site scan on AdminBolt PostgreSQL (Batch E4b).
 *
 * No RLS in front of these queries, so history and every scan write are
 * scoped by buyer_id, and candidate listings reproduce the old
 * `sites_public` rules explicitly (the same identity rules as
 * lib/db/queries/dashboard-pages.ts): approved only, never the viewer's
 * own site, and the real domain only for a non-banned admin, an active
 * PPV wallet unlock (unexpired, not reversed), a legacy quota unlock,
 * or a party to an order for that site — everyone else gets the masked
 * domain. Seller names/avatars and the seller's user id are never
 * selected into the response ("Verified Seller" surfaces show no
 * identity here at all). Real domains are returned in a separate
 * server-only map solely so the rerank pass can scan homepages through
 * lib/site-scanner.ts (safe-fetch SSRF protection); the route must never
 * put that map in a response.
 *
 * Starting a scan is one transaction under a per-buyer advisory lock:
 * the hourly rate limit is counted, the pending row inserted and old
 * unsaved history pruned together, so parallel requests cannot race
 * past the limit. Saving a scan is likewise locked and capped.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const SCAN_LIMIT_PER_HOUR = 5;
export const MAX_UNSAVED_SCANS = 10;
export const MAX_SAVED_SCANS = 10;

/** Rate-limit + insert + prune, atomically. Null when the hourly limit is hit. */
export async function startBuyerScanPg(
  buyerId: string,
  input: { url: string; autoOrder: boolean; maxBudget: number | null; maxSites: number | null }
): Promise<string | null> {
  if (!UUID_RE.test(buyerId)) return null;
  return getDb().transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`buyer-scan:${buyerId}`}, 0))`);
    const [recent] = await tx
      .select({ n: count() })
      .from(buyerSiteScans)
      .where(
        and(eq(buyerSiteScans.buyerId, buyerId), gte(buyerSiteScans.createdAt, new Date(Date.now() - 60 * 60_000)))
      );
    if (Number(recent?.n ?? 0) >= SCAN_LIMIT_PER_HOUR) return null;

    const [scan] = await tx
      .insert(buyerSiteScans)
      .values({
        buyerId,
        url: input.url,
        status: "pending",
        autoOrder: input.autoOrder,
        maxBudget: input.maxBudget,
        maxSites: input.maxSites,
      })
      .returning({ id: buyerSiteScans.id });

    // Keep history bounded: latest MAX_UNSAVED_SCANS unsaved scans only;
    // saved scans are never touched here.
    const unsaved = await tx
      .select({ id: buyerSiteScans.id })
      .from(buyerSiteScans)
      .where(and(eq(buyerSiteScans.buyerId, buyerId), eq(buyerSiteScans.isSaved, false)))
      .orderBy(desc(buyerSiteScans.createdAt))
      .limit(1000);
    const stale = unsaved.slice(MAX_UNSAVED_SCANS).map((r) => r.id);
    if (stale.length) {
      await tx
        .delete(buyerSiteScans)
        .where(and(eq(buyerSiteScans.buyerId, buyerId), eq(buyerSiteScans.isSaved, false), inArray(buyerSiteScans.id, stale)));
    }
    return scan.id;
  });
}

export interface ScanPatch {
  status?: string;
  errorMessage?: string | null;
  detectedNiche?: string | null;
  confidence?: number;
  matchedKeywords?: string[];
  resultSiteIds?: string[];
  autoOrderStatus?: string;
}

/** One own scan row, allowlisted fields only. Best-effort callers may ignore the result. */
export async function updateOwnScanPg(buyerId: string, scanId: string, patch: ScanPatch): Promise<void> {
  if (!UUID_RE.test(buyerId) || !UUID_RE.test(scanId)) return;
  await getDb()
    .update(buyerSiteScans)
    .set({
      ...(patch.status !== undefined ? { status: patch.status } : {}),
      ...(patch.errorMessage !== undefined ? { errorMessage: patch.errorMessage } : {}),
      ...(patch.detectedNiche !== undefined ? { detectedNiche: patch.detectedNiche } : {}),
      // numeric(5,2)
      ...(patch.confidence !== undefined ? { confidence: String(patch.confidence) } : {}),
      ...(patch.matchedKeywords !== undefined ? { matchedKeywords: patch.matchedKeywords.slice(0, 100) } : {}),
      ...(patch.resultSiteIds !== undefined
        ? { resultSiteIds: patch.resultSiteIds.filter((id) => UUID_RE.test(id)).slice(0, 30) }
        : {}),
      ...(patch.autoOrderStatus !== undefined ? { autoOrderStatus: patch.autoOrderStatus } : {}),
    })
    .where(and(eq(buyerSiteScans.id, scanId), eq(buyerSiteScans.buyerId, buyerId)));
}

/** The two fixed AI-niche settings keys, nothing else from site_settings. */
export async function dbAiNicheSettings() {
  const rows = await getDb()
    .select({ key: siteSettings.key, value: siteSettings.value })
    .from(siteSettings)
    .where(inArray(siteSettings.key, ["ai_niche_detection_providers", "ai_niche_detection_min_confidence"]));
  const rawProviders = rows.find((r) => r.key === "ai_niche_detection_providers")?.value;
  const allowed = ["openai", "gemini", "claude"] as const;
  const providers = Array.isArray(rawProviders)
    ? allowed.filter((p) => rawProviders.includes(p))
    : [];
  const min = Number(rows.find((r) => r.key === "ai_niche_detection_min_confidence")?.value ?? 40);
  return { providers, minConfidence: Number.isFinite(min) ? min : 40 };
}

export interface ScanViewer {
  id: string;
  role: string;
  isBanned: boolean;
}

/**
 * Approved display candidates for one detected/picked niche (DR first,
 * capped), masked unless the sites_public identity rules allow the real
 * domain, plus the server-only real-domain map for the rerank scan. The
 * niche goes through NICHE_LISTING_CATEGORIES (listing labels differ
 * from detector names); an unmapped niche returns no candidates rather
 * than a substitute category. Broadened display candidates are NOT by
 * themselves wallet auto-order candidates — the route applies
 * mayAutoOrderForNiche before any money moves. DR ordering and the DR
 * returned prefer the Ahrefs-verified value.
 */
export async function dbScanCandidates(viewer: ScanViewer, niche: string, limit = 30) {
  const bounded = Math.min(30, Math.max(1, Math.floor(limit) || 30));
  const listingCategories = listingCategoriesForNiche(niche);
  if (!UUID_RE.test(viewer.id) || !listingCategories.length) {
    return { sites: [], realDomainById: new Map<string, string>(), listingCategories };
  }
  const db = getDb();
  const rows = await db
    .select({
      id: sites.id,
      domain: sites.domain,
      niche: sites.niche,
      dr: sql<number | null>`coalesce(${sites.drVerified}, ${sites.dr})`,
      drVerified: sites.drVerified,
      da: sites.da,
      priceAmount: sites.priceAmount,
      turnaroundHours: sites.turnaroundHours,
      acceptsPaid: sites.acceptsPaid,
    })
    .from(sites)
    .where(and(inArray(sites.niche, listingCategories), eq(sites.status, "approved"), ne(sites.ownerId, viewer.id)))
    .orderBy(sql`coalesce(${sites.drVerified}, ${sites.dr}) desc nulls last`, sites.id)
    .limit(bounded);
  if (!rows.length) return { sites: [], realDomainById: new Map<string, string>(), listingCategories };

  const isAdmin = viewer.role === "admin" && !viewer.isBanned;
  const identity = new Set<string>();
  if (!isAdmin) {
    const ids = rows.map((r) => r.id);
    const [walletUnlocks, quotaUnlocks, orderRows] = await Promise.all([
      db
        .select({ siteId: siteUnlocks.siteId })
        .from(siteUnlocks)
        .where(
          and(
            eq(siteUnlocks.buyerId, viewer.id),
            inArray(siteUnlocks.siteId, ids),
            or(isNull(siteUnlocks.expiresAt), gt(siteUnlocks.expiresAt, new Date())),
            ne(siteUnlocks.earningStatus, "reversed")
          )
        ),
      db
        .select({ siteId: creditsLedger.relatedSiteId })
        .from(creditsLedger)
        .where(
          and(eq(creditsLedger.userId, viewer.id), eq(creditsLedger.type, "unlock_spend"), inArray(creditsLedger.relatedSiteId, ids))
        ),
      db
        .select({ siteId: orders.siteId })
        .from(orders)
        .where(and(inArray(orders.siteId, ids), or(eq(orders.buyerId, viewer.id), eq(orders.sellerId, viewer.id)))),
    ]);
    for (const r of walletUnlocks) identity.add(r.siteId);
    for (const r of quotaUnlocks) if (r.siteId) identity.add(r.siteId);
    for (const r of orderRows) identity.add(r.siteId);
  }

  const realDomainById = new Map<string, string>();
  const out = rows.map((r) => {
    if (r.domain) realDomainById.set(r.id, r.domain);
    const canSee = isAdmin || identity.has(r.id);
    return {
      id: r.id,
      domain: (canSee ? r.domain : maskDomain(r.domain)) ?? "****",
      niche: r.niche,
      dr: r.dr,
      dr_verified: r.drVerified,
      da: r.da,
      price_amount: r.priceAmount,
      turnaround_hours: r.turnaroundHours,
      accepts_paid: r.acceptsPaid,
    };
  });
  return { sites: out, realDomainById, listingCategories };
}

export async function insertScanNotificationPg(userId: string, title: string, body: string): Promise<void> {
  if (!UUID_RE.test(userId)) return;
  await getDb().insert(notifications).values({
    userId,
    type: "order",
    title: title.slice(0, 300),
    body: body.slice(0, 1000),
    link: "/dashboard/orders",
    read: false,
  });
}

const scanColumns = {
  id: buyerSiteScans.id,
  url: buyerSiteScans.url,
  detectedNiche: buyerSiteScans.detectedNiche,
  confidence: buyerSiteScans.confidence,
  status: buyerSiteScans.status,
  errorMessage: buyerSiteScans.errorMessage,
  autoOrder: buyerSiteScans.autoOrder,
  autoOrderStatus: buyerSiteScans.autoOrderStatus,
  resultSiteIds: buyerSiteScans.resultSiteIds,
  isSaved: buyerSiteScans.isSaved,
  createdAt: buyerSiteScans.createdAt,
};

/** Own history only: saved (pinned) and recent, each capped at 10. */
export async function dbScanHistory(buyerId: string) {
  if (!UUID_RE.test(buyerId)) return { saved: [], recent: [] };
  const db = getDb();
  const list = (saved: boolean, limit: number) =>
    db
      .select(scanColumns)
      .from(buyerSiteScans)
      .where(and(eq(buyerSiteScans.buyerId, buyerId), eq(buyerSiteScans.isSaved, saved)))
      .orderBy(desc(buyerSiteScans.createdAt))
      .limit(limit);
  const [saved, recent] = await Promise.all([list(true, MAX_SAVED_SCANS), list(false, MAX_UNSAVED_SCANS)]);
  const out = (rows: typeof saved) =>
    rows.map((r) => ({
      id: r.id,
      url: r.url,
      detected_niche: r.detectedNiche,
      confidence: r.confidence === null ? null : Number(r.confidence),
      status: r.status,
      error_message: r.errorMessage,
      auto_order: r.autoOrder,
      auto_order_status: r.autoOrderStatus,
      result_site_ids: r.resultSiteIds ?? [],
      is_saved: r.isSaved,
      created_at: r.createdAt.toISOString(),
    }));
  return { saved: out(saved), recent: out(recent) };
}

/**
 * Pin/unpin one own scan. Per-buyer advisory lock + row lock, so the
 * saved cap cannot be raced; asking for the state it already has is a
 * no-op success.
 */
export async function setScanSavedPg(
  buyerId: string,
  scanId: string,
  save: boolean
): Promise<"ok" | "not_found" | "cap"> {
  if (!UUID_RE.test(buyerId) || !UUID_RE.test(scanId)) return "not_found";
  return getDb().transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`buyer-scan:${buyerId}`}, 0))`);
    const [scan] = await tx
      .select({ id: buyerSiteScans.id, isSaved: buyerSiteScans.isSaved })
      .from(buyerSiteScans)
      .where(and(eq(buyerSiteScans.id, scanId), eq(buyerSiteScans.buyerId, buyerId)))
      .for("update");
    if (!scan) return "not_found";
    if (scan.isSaved === save) return "ok";
    if (save) {
      const [row] = await tx
        .select({ n: count() })
        .from(buyerSiteScans)
        .where(and(eq(buyerSiteScans.buyerId, buyerId), eq(buyerSiteScans.isSaved, true)));
      if (Number(row?.n ?? 0) >= MAX_SAVED_SCANS) return "cap";
    }
    await tx
      .update(buyerSiteScans)
      .set({ isSaved: save })
      .where(and(eq(buyerSiteScans.id, scanId), eq(buyerSiteScans.buyerId, buyerId)));
    return "ok";
  });
}
