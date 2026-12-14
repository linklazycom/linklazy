import { getSiteSettingsPg } from "@/lib/db/settings";
import {
  clawBackBonusPg,
  grantDepositBonusPg,
  lockedBonusPg,
  retryFailedBonusPg,
} from "@/lib/db/money/topup";
import {
  BONUS_SETTING_KEYS,
  DEFAULT_BONUS,
  resolveBonusSettings,
  type BonusSettings,
} from "@/lib/deposit-bonus";

/**
 * Deposit bonus on AdminBolt PostgreSQL (Batch C). The money moves live in
 * lib/db/money/topup.ts (row-locked transactions, idempotent via the
 * unique wallet_bonuses.payment_id); this module keeps the call sites.
 * The leading client argument is legacy, kept only so callers in other
 * batches keep compiling until they drop it — it is ignored.
 */

export async function getBonusSettings(_legacyClient?: unknown): Promise<BonusSettings> {
  try {
    return resolveBonusSettings(await getSiteSettingsPg([...BONUS_SETTING_KEYS]));
  } catch {
    return DEFAULT_BONUS;
  }
}

/** Sum of the unspent (non-withdrawable) bonus of one user. Never throws. */
export async function lockedBonusOf(_legacyClient: unknown, userId: string): Promise<number> {
  return lockedBonusPg(userId);
}

/**
 * Grants the deposit bonus for one successful top-up. Safe to call twice
 * for the same payment, never throws, and never affects the top-up itself
 * (best effort). The payer/amount are re-read from the released payments
 * row inside the transaction. Returns the bonus granted (0 if none).
 */
export async function grantDepositBonus(
  _legacyClient: unknown,
  input: { userId: string; paymentId: string; amount: number; provider: string }
): Promise<number> {
  return grantDepositBonusPg(input);
}

/** Admin retry of a bonus whose wallet credit failed. */
export async function retryFailedBonus(
  _legacyClient: unknown,
  bonusId: string
): Promise<{ ok: boolean; error?: string }> {
  return retryFailedBonusPg(bonusId);
}

/**
 * Takes back the UNSPENT part of a bonus (use after refunding the deposit
 * at the payment provider), atomically with the wallet debit.
 */
export async function clawBackBonus(
  _legacyClient: unknown,
  bonusId: string
): Promise<{ ok: boolean; clawed?: number; error?: string }> {
  return clawBackBonusPg(bonusId);
}
