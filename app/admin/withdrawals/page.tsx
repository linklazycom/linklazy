import Link from "next/link";
import { redirect } from "next/navigation";
import { getGuardUser } from "@/lib/auth/guard";
import { MetricChip } from "@/components/ui/metric-chip";
import { payoutSummary } from "@/lib/payout-methods";

export default async function AdminWithdrawalsPage() {
  const { user } = await getGuardUser();
  if (!user) redirect("/login?next=/admin");
  const { dbAdminWithdrawals, isActiveAdminPg } = await import("@/lib/db/queries/admin-core");
  if (!(await isActiveAdminPg(user))) redirect("/dashboard");
  const requests = await dbAdminWithdrawals(user);

  const statusTone: Record<string, "default" | "verified" | "price"> = {
    pending: "price",
    approved: "price",
    paid: "verified",
    rejected: "default",
  };

  return (
    <div>
      <h1 className="mb-6 font-display text-2xl font-medium">Withdrawal requests</h1>
      <div className="space-y-3">
        {requests?.map((r) => {
          const name = r.profiles?.full_name;
          return (
            <Link
              key={r.id}
              href={`/admin/withdrawals/${r.id}`}
              className="block rounded-chip border border-line bg-white p-4 hover:border-brand-violet"
            >
              <div className="mb-1 flex items-center justify-between">
                <span className="font-medium">
                  ৳{r.amount} — {name ?? "User"}
                </span>
                <MetricChip label="Status" value={r.status} tone={statusTone[r.status]} />
              </div>
              <p className="text-xs text-muted">
                {payoutSummary(r)} · requested {new Date(r.requested_at).toLocaleString()}
              </p>
            </Link>
          );
        })}
        {!requests?.length && <p className="text-muted">No withdrawal requests yet.</p>}
      </div>
    </div>
  );
}
