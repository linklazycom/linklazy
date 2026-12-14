import Link from "next/link";
import { MetricChip } from "@/components/ui/metric-chip";
import { ReferralLinkBox } from "@/components/dashboard/referral-link-box";
import { Money } from "@/components/currency/money";
import { getGuardUser } from "@/lib/auth/guard";

export default async function ReferralsPage() {
  const { user } = await getGuardUser();
  if (!user) return null;

  // Batch B part 1: AdminBolt PG only (lazy import), no Supabase
  // fallback. The code is the caller's own profile row and the credits
  // are scoped by referrer_id in lib/db/queries/dashboard.ts.
  const { dbDashboardReferrals } = await import("@/lib/db/queries/dashboard");
  const { referral_code, credits } = await dbDashboardReferrals(user.id);
  const profile = { referral_code };

  const totalEarned = credits.reduce((sum, c) => sum + c.amount, 0);

  const siteUrl = process.env.NEXT_PUBLIC_SITE_URL ?? "";
  const referralLink = `${siteUrl}/register?ref=${profile?.referral_code ?? ""}`;

  return (
    <div>
      <h1 className="mb-2 font-display text-2xl font-medium">Referrals</h1>
      <p className="mb-6 text-sm text-muted">
        Earn 50% of LinkLazy&apos;s commission every time someone you refer
        completes a paid order, credited automatically to your account.
      </p>

      <div className="mb-6">
        <ReferralLinkBox link={referralLink} />
      </div>

      <div className="mb-6 flex flex-wrap gap-2">
        <MetricChip label="Total earned" value={totalEarned} tone="verified" />
        <MetricChip label="Referral credits" value={credits.length} />
      </div>

      <div className="mb-8 rounded-chip border border-line bg-white p-5">
        <p className="mb-3 text-sm font-medium">Credit history</p>
        {!credits.length && (
          <p className="text-sm text-muted">
            No credits yet — share your link above to start earning.
          </p>
        )}
        <ul className="divide-y divide-line">
          {credits.map((c) => (
            <li key={c.id} className="flex items-center justify-between py-2 text-sm">
              <span className="text-muted">
                {new Date(c.created_at).toLocaleDateString()} — order {c.order_id.slice(0, 8)}
              </span>
              <span className="font-medium"><Money amount={c.amount} /></span>
            </li>
          ))}
        </ul>
      </div>

      <p className="text-sm text-muted">
        Referral credit is added straight to your withdrawable balance —
        withdraw it any time, together with any other earnings, from{" "}
        <Link href="/dashboard/wallet" className="underline">
          Wallet
        </Link>
        .
      </p>
    </div>
  );
}
