import Link from "next/link";
import { MetricChip } from "@/components/ui/metric-chip";
import { SaveScanButton } from "@/components/dashboard/save-scan-button";
import { getGuardUser } from "@/lib/auth/guard";
import { MAX_BULK_ORDER_SITES, capSiteIds } from "@/lib/order-limits";

const MAX_UNSAVED_SCANS = 10;
const MAX_SAVED_SCANS = 10;

const STATUS_TONE: Record<string, "verified" | "price" | "default"> = {
  scanned: "verified",
  pending: "price",
  failed: "default",
};

const AUTO_ORDER_LABEL: Record<string, string> = {
  placed: "Auto-order: placed",
  partial: "Auto-order: partially placed",
  insufficient_balance: "Auto-order: insufficient balance",
  skipped: "Auto-order: skipped",
};

export default async function ScanHistoryPage() {
  const { user } = await getGuardUser();
  if (!user) return null;

  // Batch E4b: own history only from AdminBolt PG (lazy import). Saved
  // scans are pinned and never pruned — shown first, regardless of age;
  // unsaved scans mirror the scan API's latest-10 cap.
  const { dbScanHistory } = await import("@/lib/buyer-scan-db");
  const { saved, recent } = await dbScanHistory(user.id);

  const scans = [...saved, ...recent];

  return (
    <div>
      <div className="mb-2 flex items-center justify-between">
        <h1 className="font-display text-2xl font-medium">Your site scans</h1>
        <Link href="/dashboard/scan-site" className="text-sm text-brand-blue underline">
          + New scan
        </Link>
      </div>
      <p className="mb-6 text-xs text-muted">
        History keeps your latest {MAX_UNSAVED_SCANS} scans automatically. Save up to{" "}
        {MAX_SAVED_SCANS} scans you want to keep longer — saved scans are pinned here and
        aren&apos;t removed when newer scans push older ones out.
      </p>

      {!scans.length && (
        <p className="text-sm text-muted">
          You haven&apos;t scanned a site yet.{" "}
          <Link href="/dashboard/scan-site" className="underline">
            Scan one now
          </Link>
          .
        </p>
      )}

      {saved.length > 0 && (
        <p className="mb-2 text-xs font-medium text-muted">Saved ({saved.length}/{MAX_SAVED_SCANS})</p>
      )}

      <div className="space-y-3">
        {scans.map((s, i) => (
          <div key={s.id}>
            {saved.length > 0 && i === saved.length && (
              <p className="mb-2 mt-5 text-xs font-medium text-muted">Recent</p>
            )}
            <div className="rounded-chip border border-line bg-white p-4">
              <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                <span className="font-mono font-medium">{s.url}</span>
                <div className="flex items-center gap-2">
                  <MetricChip label="Status" value={s.status} tone={STATUS_TONE[s.status] ?? "default"} />
                  <SaveScanButton scanId={s.id} initialSaved={s.is_saved} />
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2 text-sm text-muted">
                {s.detected_niche && <span>Niche: {s.detected_niche}</span>}
                {s.confidence != null && <span>· {s.confidence}% confidence</span>}
                {s.result_site_ids?.length > 0 && (
                  <span>· {s.result_site_ids.length} site(s) matched</span>
                )}
                <span>· {new Date(s.created_at).toLocaleDateString()}</span>
              </div>

              {s.status === "failed" && s.error_message && (
                <p className="mt-2 text-sm text-red-600">{s.error_message}</p>
              )}

              {s.auto_order && s.auto_order_status && (
                <p className="mt-2 text-sm">{AUTO_ORDER_LABEL[s.auto_order_status] ?? s.auto_order_status}</p>
              )}

              {s.status === "scanned" && s.result_site_ids?.length > 0 && (
                <Link
                  href={`/dashboard/browse/bulk-order?ids=${capSiteIds(s.result_site_ids).join(",")}`}
                  className="mt-2 inline-block text-sm text-brand-blue underline"
                >
                  View & order {s.result_site_ids.length > MAX_BULK_ORDER_SITES ? `the first ${MAX_BULK_ORDER_SITES} of these ${s.result_site_ids.length}` : `these ${s.result_site_ids.length}`} site(s) →
                </Link>
              )}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

