import { redirect } from "next/navigation";
import { getGuardUser } from "@/lib/auth/guard";
import { StatCard } from "@/components/admin/stat-card";
import { RetryTaskButton } from "@/components/admin/operations/retry-task-button";
import { EmailHealthCard } from "@/components/admin/operations/email-health-card";
import { CRONS, CRON_TIMEZONE, cronHealth } from "@/lib/cron-schedule";

export const metadata = { title: "Admin · Operations" };
export const dynamic = "force-dynamic";

/**
 * Explicit timestamp, never the server's locale/timezone guess (a bare
 * toLocaleString() here showed the AdminBolt server clock with no label,
 * which read as "the cron ran at the wrong time"). Dhaka first — that is
 * where the owner reads this — with UTC second, because the AdminBolt
 * access logs are UTC and the two have to be compared when a job is late.
 * The panel schedules in CRON_TIMEZONE (America/Chicago), shown beside
 * each expression below.
 */
const timestampFormat = (timeZone: string) =>
  new Intl.DateTimeFormat("en-GB", {
    timeZone,
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
const DHAKA = timestampFormat("Asia/Dhaka");
const UTC = timestampFormat("UTC");

function formatTimestamp(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return `${DHAKA.format(d)} Asia/Dhaka (${UTC.format(d)} UTC)`;
}

export default async function AdminOperationsPage() {
  const { user } = await getGuardUser();
  if (!user) redirect("/login?next=/admin");
  const { dbAdminOperations, isActiveAdminPg } = await import("@/lib/db/queries/admin-core");
  if (!(await isActiveAdminPg(user))) redirect("/dashboard");
  // Queue health and paid-tool usage are SQL counts/aggregates over the
  // whole window; a missing cron_runs table shows every job as
  // "never run" (lib/db/queries/admin-core.ts).
  const {
    queued,
    overdueQueued,
    stuckRunning,
    failedCount,
    succeeded24,
    failed,
    usageRows,
    cronRows,
    cronTableMissing,
  } = await dbAdminOperations(user, new Date());
  const crons = cronHealth(CRONS, cronRows, new Date());
  const cronIcon = { ok: "✅", late: "⚠️", failing: "❌", never: "⏳", external: "➖", retired: "➖" } as const;

  return (
    <div className="max-w-5xl space-y-8">
      <div>
        <h1 className="font-display text-2xl font-medium">Operations</h1>
        <p className="text-sm text-muted">ব্যাকগ্রাউন্ড কাজ (লিংক-চেক ইত্যাদি) ঠিকমতো চলছে কিনা, ব্যর্থ কাজ, আর পেইড টুলগুলোর ব্যবহার ও ফেরতের হার — এক জায়গায়।</p>
      </div>

      <section className="grid gap-3 sm:grid-cols-4">
        <StatCard label="Queued now" value={queued} hint={overdueQueued > 0 ? `${overdueQueued} overdue (6h+)` : "none overdue"} />
        <StatCard label="Stuck running" value={stuckRunning} hint="locked 30+ minutes" />
        <StatCard label="Failed (7 days)" value={failedCount} />
        <StatCard label="Succeeded (24h)" value={succeeded24} />
      </section>
      {(overdueQueued > 0 || stuckRunning > 0) && (
        <p className="rounded-chip bg-amber-50 p-3 text-sm text-amber-900">
          ⚠️ কিছু কাজ আটকে আছে। দৈনিক cron (run-tasks) চলছে কিনা AdminBolt প্যানেলের Cron Jobs-এ দেখুন; আটকে-থাকা &quot;running&quot; কাজ পরের রানে নিজে আবার কিউতে যায়।
        </p>
      )}

      <section className="space-y-2">
        <h2 className="font-display text-lg font-medium">Scheduled jobs (cron)</h2>
        <p className="text-xs text-muted">
          প্রতিটি স্বয়ংক্রিয় কাজ শেষবার কবে সফলভাবে চলেছে। ⚠️ late মানে প্রত্যাশিত সময়ে চলেনি (AdminBolt প্যানেলের Cron Jobs ও Logs দেখুন); ❌ মানে শেষ রান ত্রুটি দিয়েছে; ⏳ মানে এখনো কোনো রান রেকর্ড হয়নি (ডেপ্লয়ের পর প্রথম নির্ধারিত সময় পর্যন্ত স্বাভাবিক)।
        </p>
        {cronTableMissing && <p className="rounded-chip bg-amber-50 p-3 text-sm text-amber-900">cron_runs টেবিল পড়া যায়নি।</p>}
        <div className="overflow-x-auto rounded-chip border border-line bg-white">
          <table className="w-full text-left text-sm">
            <tbody>
              {crons.map((c) => (
                <tr key={c.def.name} className="border-t border-line first:border-t-0">
                  <td className="p-2">{cronIcon[c.state]}</td>
                  <td className="p-2">
                    <span className="font-medium">{c.def.label}</span>
                    <span className="ml-2 font-mono text-xs text-muted">{c.def.name}</span>
                    <span className="block font-mono text-xs text-muted">
                      {c.def.schedule ? `${c.def.schedule} ${CRON_TIMEZONE}` : "not scheduled"}
                    </span>
                  </td>
                  <td className="p-2 text-xs text-muted">{c.lastOkAt ? `last success ${formatTimestamp(c.lastOkAt)}` : "—"}</td>
                  <td className="p-2 text-xs text-muted">{c.state === "ok" ? "" : c.detail}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section className="space-y-2">
        <h2 className="font-display text-lg font-medium">Email</h2>
        <p className="text-xs text-muted">ইমেইল (অর্ডার/উইথড্রয়াল/ব্যাকলিংক নোটিফিকেশন) ঠিকমতো যাচ্ছে কিনা পরীক্ষা করুন।</p>
        <EmailHealthCard />
      </section>

      <section className="space-y-2">
        <h2 className="font-display text-lg font-medium">Failed tasks (last 7 days)</h2>
        {failed.map((t) => (
          <div key={t.id} className="flex flex-wrap items-start justify-between gap-3 rounded-chip border border-line bg-white p-3 text-sm">
            <div className="min-w-0">
              <p className="font-medium">
                {t.type} <span className="text-xs font-normal text-muted">· {t.attempts}/{t.max_attempts} attempts · {t.user_id ? (t.user_name ?? "User") : "system"}</span>
              </p>
              <p className="break-words text-xs text-muted">{t.last_error ?? "No error text"}</p>
              <p className="text-xs text-muted">{formatTimestamp(t.finished_at ?? t.created_at)}</p>
            </div>
            <RetryTaskButton id={t.id} />
          </div>
        ))}
        {!failed.length && <p className="text-sm text-muted">No failed tasks. 🎉</p>}
      </section>

      <section className="space-y-2">
        <h2 className="font-display text-lg font-medium">Paid tool usage (last 30 days)</h2>
        <p className="text-xs text-muted">
          এখানে ব্যবহারকারীর কাছ থেকে নেওয়া চার্জ দেখা যায় (আপনার আয়)। প্রোভাইডারকে আপনি কত দিচ্ছেন সেই খরচ সিস্টেমে রেকর্ড হয় না — তা প্রোভাইডারের নিজস্ব ড্যাশবোর্ডে দেখুন। ফেরতের হার বেশি মানে সেই টুল ব্যবহারকারীদের জন্য প্রায়ই ব্যর্থ হচ্ছে।
        </p>
        <div className="overflow-x-auto rounded-chip border border-line bg-white">
          <table className="w-full text-left text-sm">
            <thead className="text-xs text-muted">
              <tr>
                <th className="p-2">Tool</th>
                <th className="p-2">Charged</th>
                <th className="p-2">Revenue (৳)</th>
                <th className="p-2">Refunded</th>
                <th className="p-2">Refund rate</th>
                <th className="p-2">Free uses</th>
              </tr>
            </thead>
            <tbody>
              {usageRows.map((r) => (
                <tr key={r.action} className="border-t border-line">
                  <td className="p-2 font-mono text-xs">{r.action}</td>
                  <td className="p-2">{r.charged}</td>
                  <td className="p-2">{r.chargedAmount.toLocaleString()}</td>
                  <td className="p-2">{r.refunded}</td>
                  <td className={`p-2 ${r.refundRate >= 20 ? "font-medium text-red-600" : ""}`}>{r.refundRate}%</td>
                  <td className="p-2">{r.free}</td>
                </tr>
              ))}
              {!usageRows.length && (
                <tr>
                  <td className="p-3 text-muted" colSpan={6}>No usage yet.</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
