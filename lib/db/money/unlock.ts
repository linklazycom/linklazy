import { and, desc, eq, gt, isNull, lte, ne, or } from "drizzle-orm";
import { getDb } from "@/lib/db/client";
import { creditsLedger, profiles, siteUnlocks, sites, walletLedger } from "@/lib/db/schema";
import { MoneyError, adjustWalletTx, adminSettingNumberTx, lockProfileTx, requireAdminTx } from "./wallet";
import { sanitizeError } from "@/lib/task-utils";

/**
 * Pay-per-view unlock on PG: mirror of unlock_site_with_wallet
 * (schema-dump.sql). This is a seller-set wallet charge to unlock listing
 * details — NOT payment for delivered views. 20% platform fee, seller
 * earning held 'pending' for admin_settings.ppv_earning_hold_days
 * (default 4), then released by the release-ppv-earnings cron.
 */

export interface UnlockResult {
  ok: boolean;
  error: string | null;
  expiresAt: string | null;
}

export async function unlockSiteWithWalletPg(input: { buyerId: string; siteId: string }): Promise<UnlockResult> {
  return getDb().transaction(async (tx) => {
    // RPC locked the site row first, then the buyer profile — keep that
    // order everywhere to avoid lock-order deadlocks with the reverse path.
    const siteRows = await tx.select().from(sites).where(eq(sites.id, input.siteId)).for("update");
    const site = siteRows[0];
    if (!site) return { ok: false, error: "Site not found.", expiresAt: null };
    // Batch A part 2, stricter than the RPC: only an approved listing can
    // be unlocked. The RPC never checked status, so a known pending /
    // rejected / suspended id could be charged for a listing the detail
    // read then (correctly) refuses to show. Same message as a missing
    // row, so the response does not reveal that the listing exists.
    if (site.status !== "approved") return { ok: false, error: "Site not found.", expiresAt: null };
    if (site.ownerId === input.buyerId) return { ok: false, error: "You cannot unlock your own site.", expiresAt: null };
    if (!site.payPerViewEnabled || site.viewPrice === null) {
      return { ok: false, error: "This site is not available for pay-per-view.", expiresAt: null };
    }

    const existing = await tx
      .select()
      .from(siteUnlocks)
      .where(
        and(
          eq(siteUnlocks.buyerId, input.buyerId),
          eq(siteUnlocks.siteId, input.siteId),
          or(isNull(siteUnlocks.expiresAt), gt(siteUnlocks.expiresAt, new Date())),
          ne(siteUnlocks.earningStatus, "reversed")
        )
      )
      .orderBy(desc(siteUnlocks.unlockedAt))
      .limit(1);
    if (existing[0]) {
      // Idempotent re-unlock: already paid, no second charge.
      return { ok: true, error: null, expiresAt: existing[0].expiresAt?.toISOString() ?? null };
    }

    // Batch A defect (closed in C): a legacy plan-quota unlock already
    // reveals this listing (credits_ledger 'unlock_spend', no expiry in
    // every read path), so never charge the wallet for it again.
    const [quotaUnlock] = await tx.select({ id: creditsLedger.id }).from(creditsLedger).where(and(
      eq(creditsLedger.userId, input.buyerId),
      eq(creditsLedger.type, "unlock_spend"),
      eq(creditsLedger.relatedSiteId, input.siteId),
    )).limit(1);
    if (quotaUnlock) return { ok: true, error: null, expiresAt: null };

    const buyer = await lockProfileTx(tx, input.buyerId);
    if (!buyer) return { ok: false, error: "Buyer profile not found.", expiresAt: null };
    if (buyer.walletBalance < site.viewPrice) {
      return { ok: false, error: "Insufficient wallet balance. Please top up.", expiresAt: null };
    }

    const platformFee = Math.round(site.viewPrice * 0.2);
    const sellerEarning = site.viewPrice - platformFee;
    const expiresAt =
      site.accessDurationDays === null
        ? null
        : new Date(Date.now() + site.accessDurationDays * 24 * 3600 * 1000);
    const holdDays = (await adminSettingNumberTx(tx, "ppv_earning_hold_days")) ?? 4;

    const balanceAfter = buyer.walletBalance - site.viewPrice;
    await tx.update(profiles).set({ walletBalance: balanceAfter }).where(eq(profiles.id, input.buyerId));
    // Two ledger rows that add up to exactly the amount taken (RPC split).
    await tx.insert(walletLedger).values([
      {
        userId: input.buyerId,
        type: "unlock_spend",
        amount: -sellerEarning,
        relatedSiteId: input.siteId,
        relatedUserId: site.ownerId,
        balanceAfter,
        notes: "Site detail unlock (pay-per-view)",
      },
      {
        userId: input.buyerId,
        type: "platform_fee",
        amount: -platformFee,
        relatedSiteId: input.siteId,
        relatedUserId: site.ownerId,
        balanceAfter,
        notes: "LinkLazy platform fee (20%)",
      },
    ]);
    await tx.insert(siteUnlocks).values({
      buyerId: input.buyerId,
      siteId: input.siteId,
      expiresAt,
      pricePaid: site.viewPrice,
      platformFee,
      sellerEarning,
      earningStatus: "pending",
      earningReleaseAt: new Date(Date.now() + holdDays * 24 * 3600 * 1000),
    });
    return { ok: true, error: null, expiresAt: expiresAt?.toISOString() ?? null };
  });
}

/** Admin reversal of a pending unlock: claim + buyer refund, one tx. */
export async function reverseSiteUnlockPg(input: { unlockId: string; adminId: string }): Promise<void> {
  await getDb().transaction(async (tx) => {
    await requireAdminTx(tx, input.adminId);
    const rows = await tx.select().from(siteUnlocks).where(eq(siteUnlocks.id, input.unlockId)).for("update");
    const unlock = rows[0];
    if (!unlock) throw new MoneyError("Unlock not found", 404, "not_found");
    if (unlock.earningStatus !== "pending") {
      throw new MoneyError(
        "Only pending (not yet released) earnings can be reversed. This one has already been released to the seller.",
        400,
        "not_pending"
      );
    }
    await tx
      .update(siteUnlocks)
      .set({ earningStatus: "reversed", expiresAt: new Date() })
      .where(eq(siteUnlocks.id, unlock.id));
    // Ledger type/note kept exactly as the Supabase route writes them.
    await adjustWalletTx(tx, {
      userId: unlock.buyerId,
      delta: unlock.pricePaid,
      type: "topup",
      relatedSiteId: unlock.siteId,
      notes: "Refund — pay-per-view unlock reversed by admin",
    });
  });
}

/**
 * Cron: release due PPV earnings. Each unlock is claimed
 * (pending -> released) and credited in its own transaction, so a failure
 * on one row neither blocks nor double-pays the rest — same guarantee the
 * Supabase claim/credit/undo sequence gave, without the undo window.
 * A row that fails stays "pending" for the next run, but it is no longer
 * swallowed: the sanitized error is logged with the unlock id and the
 * failure count is returned, so a row that fails every night is visible
 * instead of looking like a clean run.
 */
export async function releaseDuePpvEarningsPg(): Promise<{ released: number; failures: number }> {
  const due = await getDb()
    .select({ id: siteUnlocks.id })
    .from(siteUnlocks)
    .where(and(eq(siteUnlocks.earningStatus, "pending"), lte(siteUnlocks.earningReleaseAt, new Date())));
  let released = 0;
  let failures = 0;
  for (const { id } of due) {
    try {
      const did = await getDb().transaction(async (tx) => {
        const rows = await tx
          .select({ unlock: siteUnlocks, ownerId: sites.ownerId })
          .from(siteUnlocks)
          .innerJoin(sites, eq(sites.id, siteUnlocks.siteId))
          .where(eq(siteUnlocks.id, id))
          .for("update", { of: siteUnlocks });
        const row = rows[0];
        if (!row || row.unlock.earningStatus !== "pending") return false;
        await tx.update(siteUnlocks).set({ earningStatus: "released" }).where(eq(siteUnlocks.id, id));
        if (row.unlock.sellerEarning > 0) {
          await adjustWalletTx(tx, {
            userId: row.ownerId,
            delta: row.unlock.sellerEarning,
            type: "seller_earning",
            relatedSiteId: row.unlock.siteId,
            relatedUserId: row.unlock.buyerId,
            notes: "Pay-per-view earning released after hold period",
          });
        }
        return true;
      });
      if (did) released += 1;
    } catch (error) {
      // The transaction rolled back, so the row stays pending and the
      // next run retries it — counted and logged, never hidden.
      failures += 1;
      console.error(`release-ppv-earnings: unlock ${id} failed:`, sanitizeError(error));
    }
  }
  return { released, failures };
}
