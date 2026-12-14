import { REFUND_FALLBACK_LEDGER_TYPE, REFUND_LEDGER_TYPE } from "@/lib/ledger-types";

export interface RefundCredit {
  userId: string;
  amount: number;
  notes: string;
  relatedSiteId?: string;
}

/**
 * Credits money back to a wallet with the refund ledger type, on PG
 * (Batch C). adjustWalletPg is one transaction under the profile row
 * lock, so a rejected ledger label changes nothing and retrying once
 * with the fallback type is safe. A real balance/user failure is not
 * retried. The first parameter is the retired Supabase service
 * client, kept (ignored) for not-yet-converted callers; with
 * DB_WRITES off nothing moves rather than splitting money state.
 * Error text is generic — raw DB errors never reach a route.
 */
export async function creditWalletRefund(
  _service: unknown,
  credit: RefundCredit
): Promise<{ error: { message: string } | null }> {
  if (!process.env.DATABASE_URL) {
    return { error: { message: "Wallet refunds are temporarily unavailable." } };
  }
  const { adjustWalletPg, MoneyError } = await import("@/lib/db/money/wallet");
  const args = {
    userId: credit.userId,
    delta: credit.amount,
    relatedSiteId: credit.relatedSiteId,
    notes: credit.notes,
  };
  try {
    await adjustWalletPg({ ...args, type: REFUND_LEDGER_TYPE });
    return { error: null };
  } catch (firstErr) {
    if (firstErr instanceof MoneyError) {
      return { error: { message: "Could not credit the wallet." } };
    }
    try {
      await adjustWalletPg({ ...args, type: REFUND_FALLBACK_LEDGER_TYPE });
      return { error: null };
    } catch {
      return { error: { message: "Could not credit the wallet." } };
    }
  }
}
