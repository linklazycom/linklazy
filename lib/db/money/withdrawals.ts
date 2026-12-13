import { and, eq, inArray, sql } from "drizzle-orm";
import { getDb } from "@/lib/db/client";
import { referralCredits, withdrawalRequests } from "@/lib/db/schema";
import { withdrawableWallet } from "@/lib/deposit-bonus";
import { REFUND_FALLBACK_LEDGER_TYPE, REFUND_LEDGER_TYPE } from "@/lib/ledger-types";
import { canTransition, planWithdrawal, referralAvailable } from "@/lib/withdrawal-flow";
import { MoneyError, adjustWalletTx, creditWithFallbackTx, lockProfileTx, requireAdminTx } from "./wallet";

/**
 * Withdrawals on PG. The Supabase route planned from separate reads, debited
 * via adjust_wallet_balance, inserted the request, then re-checked the
 * referral part and undid everything if a race overdrew it. Here the
 * profile row lock serialises the user's requests and plan + debit +
 * request row commit in ONE transaction, so the re-check/undo is unneeded.
 * Rules themselves are the shared pure helpers (lib/withdrawal-flow.ts,
 * lib/deposit-bonus.ts) — wallet first, then referral credits; unspent
 * deposit bonus is spendable but never withdrawable.
 */

export interface PayoutDetails {
  method: string;
  account_number: string | null;
  account_name: string | null;
  bank_name: string | null;
  bank_branch: string | null;
  routing_number: string | null;
}

export async function createWithdrawalPg(input: {
  userId: string;
  amount: number;
  details: PayoutDetails;
}): Promise<void> {
  await getDb().transaction(async (tx) => {
    const profile = await lockProfileTx(tx, input.userId);
    if (!profile) throw new MoneyError("Not found", 404, "not_found");

    const credits = await tx
      .select({ amount: referralCredits.amount })
      .from(referralCredits)
      .where(eq(referralCredits.referrerId, input.userId));
    const totalReferralEarned = credits.reduce((sum, c) => sum + c.amount, 0);

    const bonusRes = await tx.execute(sql`
      select coalesce(sum(remaining), 0) as locked from wallet_bonuses
      where user_id = ${input.userId} and status = 'granted'`);
    const lockedBonus = Number((bonusRes.rows[0] as { locked: unknown })?.locked ?? 0);
    const walletBalance = withdrawableWallet(profile.walletBalance, lockedBonus);

    const requests = await tx
      .select({
        amount: withdrawalRequests.amount,
        status: withdrawalRequests.status,
        wallet_reserved: withdrawalRequests.walletReserved,
      })
      .from(withdrawalRequests)
      .where(
        and(
          eq(withdrawalRequests.userId, input.userId),
          inArray(withdrawalRequests.status, ["pending", "approved", "paid"])
        )
      );

    const plan = planWithdrawal(input.amount, walletBalance, referralAvailable(totalReferralEarned, requests));
    if (!plan.ok) {
      throw new MoneyError(`You can withdraw at most ৳${plan.available}.`, 400, "over_available");
    }

    if (plan.fromWallet > 0) {
      await adjustWalletTx(tx, {
        userId: input.userId,
        delta: -plan.fromWallet,
        type: "withdrawal",
        notes: "Reserved for withdrawal request",
      });
    }
    await tx.insert(withdrawalRequests).values({
      userId: input.userId,
      amount: input.amount,
      bkashNumber: input.details.method === "bkash" ? input.details.account_number : null,
      method: input.details.method,
      accountNumber: input.details.account_number,
      accountName: input.details.account_name,
      bankName: input.details.bank_name,
      bankBranch: input.details.bank_branch,
      routingNumber: input.details.routing_number,
      walletReserved: plan.fromWallet,
    });
  });
}

export interface AdminWithdrawalResult {
  refunded?: number;
  warning?: string;
  email: {
    userId: string;
    amount: number;
    method: string | null;
    bkash_number: string | null;
    account_number: string | null;
    account_name: string | null;
    bank_name: string | null;
  };
}

/**
 * Admin moves a request forward (pending -> approved/rejected,
 * approved -> paid/rejected). Claim + reserved-wallet refund on rejection
 * commit together; the status email stays in the route (best effort).
 */
export async function adminWithdrawalPg(input: {
  requestId: string;
  adminId: string;
  target: "approved" | "rejected" | "paid";
  adminNote?: string;
  proof?: { transaction_id: string; proof_url: string | null } | null;
}): Promise<AdminWithdrawalResult> {
  return getDb().transaction(async (tx) => {
    await requireAdminTx(tx, input.adminId);
    const rows = await tx
      .select()
      .from(withdrawalRequests)
      .where(eq(withdrawalRequests.id, input.requestId))
      .for("update");
    const req = rows[0];
    if (!req) throw new MoneyError("Not found", 404, "not_found");
    if (!canTransition(req.status, input.target)) {
      throw new MoneyError(`A ${req.status} request cannot be marked ${input.target}.`, 409, "bad_transition");
    }

    await tx
      .update(withdrawalRequests)
      .set({
        status: input.target,
        adminNote: input.adminNote ?? null,
        processedAt: new Date(),
        ...(input.proof ? { transactionId: input.proof.transaction_id, proofUrl: input.proof.proof_url } : {}),
      })
      .where(eq(withdrawalRequests.id, req.id));

    const email = {
      userId: req.userId,
      amount: Number(req.amount),
      method: req.method,
      bkash_number: req.bkashNumber,
      account_number: req.accountNumber,
      account_name: req.accountName,
      bank_name: req.bankName,
    };

    if (input.target === "rejected") {
      const reserved = Number(req.walletReserved ?? 0);
      if (reserved > 0) {
        await creditWithFallbackTx(tx, {
          userId: req.userId,
          delta: reserved,
          type: REFUND_LEDGER_TYPE,
          fallbackType: REFUND_FALLBACK_LEDGER_TYPE,
          notes: "Withdrawal request rejected - reserved amount returned",
        });
        return { refunded: reserved, email };
      }
      if (req.walletReserved === null) {
        return {
          refunded: 0,
          warning:
            "This request was created before wallet reservations were recorded. Check the wallet ledger and adjust the user's wallet manually if money was reserved.",
          email,
        };
      }
    }
    return { email };
  });
}
