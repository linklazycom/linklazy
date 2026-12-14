import Link from "next/link";
import { MetricChip } from "@/components/ui/metric-chip";
import { getGuardUser } from "@/lib/auth/guard";
import { dbMatchesInbox } from "@/lib/db/queries/dashboard-pages";

const STATUS_TONE: Record<string, "verified" | "price" | "default"> = {
  accepted: "verified",
  proposed: "price",
  countered: "price",
  rejected: "default",
  expired: "default",
};

export default async function MatchesPage() {
  const { user } = await getGuardUser();
  if (!user) return null;

  // PG read: only proposals involving the signed-in user's own sites,
  // with the other party's domain masked until accepted.
  const { hasSites, matches } = await dbMatchesInbox(user);

  if (!hasSites) {
    return (
      <div>
        <h1 className="mb-4 font-display text-2xl font-medium">Exchange matches</h1>
        <p className="text-muted">
          List a site first, then visit its &quot;Find exchange partners&quot;
          page to send proposals.
        </p>
      </div>
    );
  }

  return (
    <div>
      <h1 className="mb-6 font-display text-2xl font-medium">Exchange matches</h1>
      <div className="space-y-3">
        {matches?.map((m) => {
          const siteA = m.site_a;
          const siteB = m.site_b;
          const waitingOnMe = m.initiated_by !== user.id && ["proposed", "countered"].includes(m.status);

          return (
            <Link
              key={m.id}
              href={`/dashboard/matches/${m.id}`}
              className="block rounded-chip border border-line bg-white p-4 hover:border-ink"
            >
              <div className="mb-2 flex items-center justify-between">
                <span className="font-medium">
                  {siteA?.domain} ↔ {siteB?.domain}
                </span>
                <MetricChip label="Status" value={m.status} tone={STATUS_TONE[m.status] ?? "default"} />
              </div>
              <div className="flex flex-wrap gap-2">
                {m.match_score != null && <MetricChip label="Match" value={`${m.match_score}%`} />}
                {waitingOnMe && <MetricChip label="Action needed" value="Respond" tone="price" />}
              </div>
            </Link>
          );
        })}
        {!matches?.length && <p className="text-muted">No exchange proposals yet.</p>}
      </div>
    </div>
  );
}
