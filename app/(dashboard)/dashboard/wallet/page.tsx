import Link from "next/link";
import { createClient } from "@/lib/supabase/server";
import { MetricChip } from "@/components/ui/metric-chip";
import { Money } from "@/components/currency/money";
import { WithdrawalForm } from "@/components/dashboard/withdrawal-form";
import { payoutSummary } from "@/lib/payout-methods";
import { withdrawableWallet } from "@/lib/deposit-bonus";
import { isDbReadsEnabled } from "@/lib/db/flag";
import { getGuardUser } from "@/lib/auth/guard";

const TYPE_LABEL: Record<string, string> = {
  topup: "Wallet top-up",
  unlock_spend: "Site unlock",
  seller_earning: "Earning (pay-per-view)",
  platform_fee: "Platform fee",
  withdrawal: "Withdrawal",
  order_refund: "Refund",
  admin_adjustment: "Adjustment",
  bonus: "Deposit bonus",
};

const WITHDRAWAL_STATUS_TONE: Record<string, "verified" | "price" | "default"> = {
  paid: "verified",
  approved: "price",
  pending: "price",
  rejected: "default",
};

export default async function WalletPage() {
  const supabase = await createClient();
  const { user } = await getGuardUser();

  // Migration Batch 6: Drizzle reads behind DB_READS (lazy import so pg
  // never loads when the flag is off), Supabase fallback on flag off/error.
  // Identity still comes from the Supabase session above; money writes
  // (top-up, withdrawal) stay on Supabase.
  type WalletPageData = {
    profile: { wallet_balance: number } | null;
    entries: {
      id: string; type: string; amount: number; balance_after: number;
      related_site_id: string | null; notes: string | null; created_at: string;
      sites: { domain: string | null } | null;
    }[] | null;
    pendingEarnings: {
      seller_earning: number; earning_release_at: string | null;
      sites: { owner_id: string; domain: string | null };
    }[] | null;
    referralCredits: { amount: number }[] | null;
    withdrawalRequests: {
      id: string; amount: number; bkash_number: string | null; method: string;
      account_number: string | null; account_name: string | null;
      bank_name: string | null; transaction_id: string | null;
      proof_url: string | null; status: string; admin_note: string | null;
      requested_at: string;
    }[] | null;
    bonusRows: { remaining: number }[] | null;
  };

  async function loadFromDb(): Promise<WalletPageData> {
    const { dbDashboardProfile, dbWallet } = await import("@/lib/db/queries/dashboard");
    const profile = await dbDashboardProfile(user!.id);
    if (!profile) throw new Error("profile not in AdminBolt PG yet");
    const wallet = await dbWallet(user!.id);
    return {
      profile: { wallet_balance: profile.wallet_balance },
      entries: wallet.entries,
      pendingEarnings: wallet.pending_earnings,
      referralCredits: wallet.referral_credits,
      withdrawalRequests: wallet.withdrawal_requests,
      bonusRows: wallet.bonus_rows,
    };
  }

  async function loadFromSupabase(): Promise<WalletPageData> {
    const { data: profile } = await supabase
      .from("profiles")
      .select("wallet_balance")
      .eq("id", user!.id)
      .single();

    const { data: entries } = await supabase
      .from("wallet_ledger")
      .select("id, type, amount, balance_after, related_site_id, notes, created_at, sites(domain)")
      .eq("user_id", user!.id)
      .order("created_at", { ascending: false })
      .limit(100);

    // Pending pay-per-view earnings (not yet in wallet_balance) for sellers.
    const { data: pendingEarnings } = await supabase
      .from("site_unlocks")
      .select("seller_earning, earning_release_at, sites!inner(owner_id, domain)")
      .eq("sites.owner_id", user!.id)
      .eq("earning_status", "pending")
      .order("earning_release_at", { ascending: true });

    const { data: referralCredits } = await supabase
      .from("referral_credits")
      .select("amount")
      .eq("referrer_id", user!.id);

    const { data: withdrawalRequests } = await supabase
      .from("withdrawal_requests")
      .select(
        "id, amount, bkash_number, method, account_number, account_name, bank_name, transaction_id, proof_url, status, admin_note, requested_at"
      )
      .eq("user_id", user!.id)
      .order("requested_at", { ascending: false })
      .limit(20);

    const { data: bonusRows } = await supabase
      .from("wallet_bonuses")
      .select("remaining")
      .eq("user_id", user!.id)
      .eq("status", "granted");

    return {
      profile,
      entries: entries as WalletPageData["entries"],
      pendingEarnings: pendingEarnings as WalletPageData["pendingEarnings"],
      referralCredits,
      withdrawalRequests,
      bonusRows: bonusRows as WalletPageData["bonusRows"],
    };
  }

  let walletData: WalletPageData;
  if (isDbReadsEnabled()) {
    try { walletData = await loadFromDb(); } catch { walletData = await loadFromSupabase(); }
  } else {
    walletData = await loadFromSupabase();
  }
  const { profile, entries, pendingEarnings, referralCredits, withdrawalRequests, bonusRows } =
    walletData;

  const pendingTotal = (pendingEarnings ?? []).reduce((sum, e) => sum + e.seller_earning, 0);

  // Same "available to withdraw" math as /api/withdrawals: wallet balance
  // plus referral credits, minus whatever's already locked in a pending,
  // approved, or paid withdrawal request.
  const totalReferralEarned = (referralCredits ?? []).reduce((sum, c) => sum + c.amount, 0);

  const totalLocked = (withdrawalRequests ?? [])
    .filter((r) => r.status === "pending" || r.status === "approved" || r.status === "paid")
    .reduce((sum, r) => sum + r.amount, 0);

  // Unspent deposit bonus can be spent on the platform but not withdrawn (Batch 19C).
  const lockedBonus = (bonusRows ?? []).reduce((sum, b) => sum + Number(b.remaining ?? 0), 0);

  const availableToWithdraw = Math.max(
    0,
    totalReferralEarned + withdrawableWallet(profile?.wallet_balance ?? 0, lockedBonus) - totalLocked
  );

  return (
    <div className="max-w-2xl">
      <div className="mb-6 flex items-center justify-between">
        <h1 className="font-display text-2xl font-medium">Wallet</h1>
        <Link href="/dashboard/billing" className="text-sm text-brand-blue underline">
          Top up
        </Link>
      </div>

      <div className="mb-6 flex flex-wrap gap-2">
        <MetricChip label="Balance" value={profile?.wallet_balance ?? 0} tone="price" />
        {lockedBonus > 0 && <MetricChip label="Bonus (spend only)" value={lockedBonus} />}
        {pendingTotal > 0 && <MetricChip label="Pending earnings" value={pendingTotal} />}
        {totalReferralEarned > 0 && <MetricChip label="Referral credit" value={totalReferralEarned} />}
      </div>

      {pendingEarnings && pendingEarnings.length > 0 && (
        <div className="mb-8 rounded-chip border border-line bg-white p-4">
          <p className="mb-2 text-sm font-medium">Pending pay-per-view earnings</p>
          <p className="mb-3 text-xs text-muted">
            These will move into your balance automatically once the hold period passes.
          </p>
          <div className="space-y-2">
            {pendingEarnings.map((e, i) => {
              const site = e.sites as unknown as { domain: string };
              return (
                <div key={i} className="flex items-center justify-between text-sm">
                  <span>{site?.domain ?? "—"}</span>
                  <span className="text-muted">
                    <Money amount={e.seller_earning} /> — releases{" "}
                    {e.earning_release_at ? new Date(e.earning_release_at).toLocaleDateString() : "—"}
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      )}

      <div className="mb-8 rounded-chip border border-line bg-white p-4">
        <h2 className="mb-1 text-sm font-medium">Withdraw</h2>
        <p className="mb-3 text-xs text-muted">
          Available to withdraw: ৳{availableToWithdraw.toLocaleString()} (wallet balance
          {totalReferralEarned > 0 ? " + referral credit" : ""}, minus any request already in
          progress{lockedBonus > 0 ? " and your unspent bonus, which can only be spent on LinkLazy" : ""}). Requests are reviewed manually — you&apos;ll see the status below once submitted.
        </p>
        <WithdrawalForm available={availableToWithdraw} />
      </div>

      {withdrawalRequests && withdrawalRequests.length > 0 && (
        <div className="mb-8">
          <h2 className="mb-3 font-display text-lg font-medium">Withdrawal requests</h2>
          <div className="space-y-2">
            {withdrawalRequests.map((r) => (
              <div key={r.id} className="rounded-chip border border-line bg-white p-3">
                <div className="flex items-center justify-between">
                  <span className="text-sm font-medium">৳{r.amount.toLocaleString()}</span>
                  <MetricChip
                    label="Status"
                    value={r.status}
                    tone={WITHDRAWAL_STATUS_TONE[r.status] ?? "default"}
                  />
                </div>
                <p className="mt-1 text-xs text-muted">
                  To {payoutSummary(r, { mask: true })} · {new Date(r.requested_at).toLocaleString()}
                </p>
                {r.transaction_id && (
                  <p className="mt-1 text-xs text-muted">
                    <span className="font-medium">Transaction ID: </span>
                    {r.transaction_id}
                    {r.proof_url && (
                      <>
                        {" · "}
                        <a href={r.proof_url} target="_blank" rel="noopener noreferrer" className="text-brand-blue underline">
                          Proof
                        </a>
                      </>
                    )}
                  </p>
                )}
                {r.admin_note && (
                  <p className="mt-1 text-xs text-muted">
                    <span className="font-medium">Note: </span>
                    {r.admin_note}
                  </p>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      <h2 className="mb-3 font-display text-lg font-medium">Transaction history</h2>
      <div className="space-y-2">
        {entries?.map((entry) => {
          const site = entry.sites as unknown as { domain: string } | null;
          return (
            <div
              key={entry.id}
              className="flex items-center justify-between rounded-chip border border-line bg-white p-3"
            >
              <div>
                <p className="text-sm font-medium">{TYPE_LABEL[entry.type] ?? entry.type}</p>
                {site?.domain && <p className="text-xs text-muted">{site.domain}</p>}
                {entry.notes && <p className="text-xs text-muted">{entry.notes}</p>}
                <p className="text-xs text-muted">
                  {new Date(entry.created_at).toLocaleString()}
                </p>
              </div>
              <span
                className={`font-mono text-sm ${entry.amount >= 0 ? "text-emerald-600" : "text-red-600"}`}
              >
                {entry.amount >= 0 ? "+" : ""}
                <Money amount={entry.amount} />
              </span>
            </div>
          );
        })}
        {!entries?.length && <p className="text-muted">No transactions yet.</p>}
      </div>
    </div>
  );
}
