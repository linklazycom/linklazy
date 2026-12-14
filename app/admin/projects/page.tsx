import Link from "next/link";
import { getGuardUser } from "@/lib/auth/guard";
import { getFlags } from "@/lib/feature-flags";
import { StatCard } from "@/components/admin/stat-card";
import { AdminProjectActions } from "@/components/admin/projects/admin-project-actions";
import { personLabel, shortDate, uniqueIds } from "@/lib/admin-seo";

export const metadata = { title: "Admin · Projects" };
export const dynamic = "force-dynamic";

export default async function AdminProjectsPage({ searchParams }: { searchParams: Promise<{ q?: string }> }) {
  const { q: rawQ } = await searchParams;
  const q = (rawQ ?? "").trim().toLowerCase().replace(/[%,()*]/g, "").slice(0, 80);
  const { user } = await getGuardUser();
  if (!user) return null;
  // Batch E2: AdminBolt PG (lazy import); the query re-checks the admin
  // role in PG and refuses banned/suspended admins. The pause columns
  // exist in PG, so the old pre-SQL-071 fallback is gone.
  const { dbAdminProjects, dbPeopleByIds } = await import("@/lib/projects/queries");
  const [flags, data] = await Promise.all([getFlags(["feature_tool_projects"]), dbAdminProjects(user.id)]);
  if (!data) return null;
  const rows = data.rows;
  const owners = new Set(rows.map((r) => r.user_id as string)).size;
  const withNiche = rows.filter((r) => (r.niche as string | null)?.trim()).length;
  const niches = new Map<string, number>();
  for (const r of rows) {
    const n = ((r.niche as string | null) ?? "").trim().toLowerCase();
    if (n) niches.set(n, (niches.get(n) ?? 0) + 1);
  }
  const topNiches = [...niches.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10);

  const paused = rows.filter((r) => r.suspended_at);
  const matching = q ? rows.filter((r) => `${r.domain as string} ${r.name as string}`.toLowerCase().includes(q)) : rows;
  const recent = matching.slice(0, 25);
  const shown = [...paused.filter((r) => !recent.some((x) => x.id === r.id)), ...recent];
  const ownerIds = uniqueIds(shown.map((r) => r.user_id as string));
  const people = new Map((await dbPeopleByIds(ownerIds)).map((p) => [p.id, p]));
  const on = flags.feature_tool_projects !== false;

  return (
    <div className="max-w-5xl space-y-6">
      <div>
        <h1 className="font-display text-2xl font-medium">Projects</h1>
        <p className="text-sm text-muted">ব্যবহারকারীরা নিজের ওয়েবসাইটকে “প্রজেক্ট” হিসেবে যোগ করে (ঠিকানা, niche, কিওয়ার্ড, প্রতিযোগী)। Opportunity Finder, Backlink monitor ও AI Content Studio এই তথ্য ব্যবহার করে। কোনো প্রজেক্ট অপব্যবহার করা হলে এখান থেকে Pause করা যায়: তখন সেটি নতুন সার্চ, AI খসড়া ও ব্যাকলিংক-মনিটর চালাতে পারে না এবং মোছাও যায় না; মালিক ইমেইল পান। প্রজেক্টের তথ্য ব্যবহারকারীর নিজের, সেটি এখান থেকে বদলানো যায় না।</p>
      </div>
      <p className={`rounded-chip p-3 text-sm ${on ? "bg-green-50 text-green-900" : "bg-amber-50 text-amber-900"}`}>{on ? "✅ টুলটি চালু আছে।" : "⚠️ টুলটি বন্ধ আছে।"} ON/OFF করতে <Link href="/admin/features" className="underline">Tools &amp; features</Link>।</p>

      <section className="grid gap-3 sm:grid-cols-4">
        <StatCard label="All projects" value={data.total} />
        <StatCard label="New in 7 days" value={data.week} />
        <StatCard label="New in 30 days" value={data.month} />
        <StatCard label="Keywords saved" value={data.keywords} />
        <StatCard label="Users with a project" value={owners} hint={rows.length >= 1000 ? "সর্বশেষ ১,০০০ প্রজেক্ট ধরে" : undefined} />
        <StatCard label="Projects with a niche" value={withNiche} hint="niche না থাকলে Opportunity Finder ভালো কাজ করে না" />
      </section>

      <section className="space-y-2">
        <h2 className="font-display text-lg font-medium">জনপ্রিয় niche</h2>
        {topNiches.length === 0 ? <p className="rounded-chip border border-line bg-white p-4 text-sm text-muted">এখনো কোনো niche লেখা হয়নি।</p> : (
          <ul className="flex flex-wrap gap-2 text-sm">{topNiches.map(([n, c]) => <li key={n} className="rounded-chip border border-line bg-white px-3 py-1">{n} · {c}</li>)}</ul>
        )}
      </section>

      <section className="space-y-2">
        <h2 className="font-display text-lg font-medium">{q ? `খোঁজার ফল: “${q}”` : "সর্বশেষ প্রজেক্ট"}{paused.length > 0 && <span className="ml-2 rounded-chip bg-amber-100 px-2 py-0.5 text-xs text-amber-900">{paused.length} paused</span>}</h2>
        <form method="get" className="flex gap-2 text-sm">
          <input name="q" defaultValue={q} placeholder="ডোমেইন বা প্রজেক্টের নাম" className="w-64 rounded-chip border border-line bg-white px-3 py-2" />
          <button type="submit" className="rounded-chip border border-line bg-white px-3 py-2">Search</button>
          {q && <Link href="/admin/projects" className="px-2 py-2 underline">Clear</Link>}
        </form>
        {shown.length === 0 ? <p className="rounded-chip border border-line bg-white p-4 text-sm text-muted">{q ? "কিছু পাওয়া যায়নি।" : "এখনো কোনো প্রজেক্ট নেই।"}</p> : (
          <div className="overflow-x-auto rounded-chip border border-line bg-white">
            <table className="w-full text-left text-sm">
              <thead className="border-b border-line text-xs text-muted"><tr><th className="p-2">Project</th><th className="p-2">Domain</th><th className="p-2">Niche</th><th className="p-2">Owner</th><th className="p-2">Created</th><th className="p-2">Status</th><th className="p-2"></th></tr></thead>
              <tbody className="divide-y divide-line">
                {shown.map((r) => (
                  <tr key={r.id as string} className={r.suspended_at ? "bg-amber-50/60" : undefined}>
                    <td className="p-2">{r.name as string}</td>
                    <td className="p-2">{r.domain as string}</td>
                    <td className="p-2">{(r.niche as string) || "—"}</td>
                    <td className="p-2">{personLabel(r.user_id as string, people)}</td>
                    <td className="p-2 whitespace-nowrap">{shortDate(r.created_at)}</td>
                    <td className="p-2">{r.suspended_at ? <span title={(r.suspended_reason as string) || undefined}>⏸ Paused{r.suspended_reason ? ` — ${r.suspended_reason as string}` : ""}</span> : "Active"}</td>
                    <td className="p-2"><AdminProjectActions id={r.id as string} paused={Boolean(r.suspended_at)} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
