import { redirect } from "next/navigation";
import { getGuardUser } from "@/lib/auth/guard";
import { MetricChip } from "@/components/ui/metric-chip";
import { Money } from "@/components/currency/money";

export default async function AdminRevenuePage({
  searchParams,
}: {
  searchParams: Promise<{ range?: string }>;
}) {
  const { range } = await searchParams;
  const days = range === "7" ? 7 : range === "90" ? 90 : 30;

  const { user } = await getGuardUser();
  if (!user) redirect("/login?next=/admin");
  const { dbAdminRevenue, isActiveAdminPg } = await import("@/lib/db/queries/admin-core");
  if (!(await isActiveAdminPg(user))) redirect("/dashboard");
  const since = new Date();
  since.setDate(since.getDate() - days);

  // SQL aggregates over the whole window (lib/db/queries/admin-core.ts):
  // commission is finalized when the buyer accepts delivery (order status
  // "accepted" — "released" is a payments status, and querying orders for
  // it once made this section always show ৳0); pay-per-view fees are the
  // platform_fee ledger entries; buckets are UTC days, months past 30 days.
  const {
    commissionTotal,
    gmvFromOrders,
    ppvFeeTotal,
    couponCostTotal,
    pendingWithdrawalTotal,
    rows,
    topSellers,
  } = await dbAdminRevenue(user, days, since);
  const totalRevenue = commissionTotal + ppvFeeTotal;

  return (
    <div>
      <div className="mb-6 flex items-center justify-between">
        <h1 className="font-display text-2xl font-medium">Revenue &amp; earnings</h1>
        <div className="flex gap-1 text-sm">
          {[
            { label: "7d", value: "7" },
            { label: "30d", value: "30" },
            { label: "90d", value: "90" },
          ].map((r) => (
            <a
              key={r.value}
              href={`/admin/revenue?range=${r.value}`}
              className={`rounded-chip border px-3 py-1.5 ${
                String(days) === r.value ? "border-ink bg-ink text-white" : "border-line bg-white"
              }`}
            >
              {r.label}
            </a>
          ))}
        </div>
      </div>

      <div className="mb-8 flex flex-wrap gap-2">
        <MetricChip label={`Total revenue (${days}d)`} value={totalRevenue} tone="price" />
        <MetricChip label="Order commissions" value={commissionTotal} />
        <MetricChip label="Pay-per-view fees" value={ppvFeeTotal} />
        <MetricChip label="GMV (paid orders)" value={gmvFromOrders} />
      </div>

      <div className="mb-8 grid gap-4 sm:grid-cols-2">
        <div className="rounded-chip border border-line bg-white p-4">
          <p className="text-xs text-muted">Coupon cost this period</p>
          <p className="mt-1 font-display text-xl">
            <Money amount={couponCostTotal} />
          </p>
        </div>
        <div className="rounded-chip border border-line bg-white p-4">
          <p className="text-xs text-muted">Pending withdrawals (all time, unpaid)</p>
          <p className="mt-1 font-display text-xl">
            <Money amount={pendingWithdrawalTotal} />
          </p>
        </div>
      </div>

      <div className="mb-8 rounded-chip border border-line bg-white p-5">
        <h2 className="mb-4 text-sm font-medium">
          Revenue by {days > 30 ? "month" : "day"}
        </h2>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[560px] text-sm">
            <thead>
              <tr className="border-b border-line text-left text-xs text-muted">
                <th className="py-2 font-normal">{days > 30 ? "Month" : "Date"}</th>
                <th className="py-2 text-right font-normal">Commission</th>
                <th className="py-2 text-right font-normal">Pay-per-view</th>
                <th className="py-2 text-right font-normal">Total</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.date} className="border-b border-line last:border-0">
                  <td className="py-2 font-mono text-xs">{r.date}</td>
                  <td className="py-2 text-right font-mono">
                    <Money amount={r.commission} />
                  </td>
                  <td className="py-2 text-right font-mono">
                    <Money amount={r.payPerView} />
                  </td>
                  <td className="py-2 text-right font-mono font-medium">
                    <Money amount={r.commission + r.payPerView} />
                  </td>
                </tr>
              ))}
              {!rows.length && (
                <tr>
                  <td colSpan={4} className="py-4 text-center text-muted">
                    No revenue recorded in this period.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      <div className="rounded-chip border border-line bg-white p-5">
        <h2 className="mb-4 text-sm font-medium">Top earning sellers — pay-per-view ({days}d)</h2>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[360px] text-sm">
            <thead>
              <tr className="border-b border-line text-left text-xs text-muted">
                <th className="py-2 font-normal">Site</th>
                <th className="py-2 text-right font-normal">Unlocks</th>
                <th className="py-2 text-right font-normal">Earned</th>
              </tr>
            </thead>
            <tbody>
              {topSellers.map((s) => (
                <tr key={s.domain} className="border-b border-line last:border-0">
                  <td className="py-2">{s.domain}</td>
                  <td className="py-2 text-right font-mono">{s.unlocks}</td>
                  <td className="py-2 text-right font-mono">
                    <Money amount={s.total} />
                  </td>
                </tr>
              ))}
              {!topSellers.length && (
                <tr>
                  <td colSpan={3} className="py-4 text-center text-muted">
                    No pay-per-view unlocks in this period.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      <p className="mt-6 text-xs text-muted">
        Commission counts as revenue as soon as the buyer accepts delivery (escrow is released to
        the seller at that point). Pay-per-view fees are counted at the moment of unlock — the
        seller&apos;s 80% share still sits in the hold period tracked on the{" "}
        <a href="/admin/ppv-unlocks" className="underline">
          Pay-per-view unlocks
        </a>{" "}
        page until it&apos;s released to their wallet.
      </p>
    </div>
  );
}
