import Link from "next/link";
import { Pagination } from "@/components/ui/pagination";
import { AdminDomainActions } from "@/components/admin/domains/admin-domain-actions";
import { listDomainsForAdmin } from "@/lib/domains/service";
import { getGuardUser } from "@/lib/auth/guard";
import { safeSearchTerm } from "@/lib/links/fields";

export const metadata = { title: "Admin · Custom domains" };
const PAGE_SIZE = 25;
const STATUSES = ["pending", "verified", "active", "disabled"];

export default async function AdminDomainsPage({ searchParams }: { searchParams: Promise<{ q?: string; status?: string; page?: string }> }) {
  const sp = await searchParams;
  const { user } = await getGuardUser();
  if (!user) return null;
  const q = safeSearchTerm(sp.q);
  const status = STATUSES.includes(sp.status ?? "") ? sp.status : undefined;
  const page = Math.max(1, Number.parseInt(sp.page ?? "1", 10) || 1);

  // Batch E1: AdminBolt PG only; the query re-checks the admin role in
  // PG profiles on top of the admin layout gate. Owner email comes from
  // the better-auth user table (profiles has no email column).
  const data = await listDomainsForAdmin(user.id, { q, status, page, pageSize: PAGE_SIZE });
  if (!data) return null;
  const { rows, count, waiting, owners } = data;
  const ownerMap = new Map(owners.map((o) => [o.id, o]));
  const totalPages = Math.max(1, Math.ceil(count / PAGE_SIZE));

  return (
    <div className="space-y-6">
      <h1 className="font-display text-2xl font-medium">Custom domains</h1>
      <div className="flex flex-wrap gap-3 text-sm">
        <span className="rounded-chip border border-line bg-white px-3 py-2">
          Provisioning: <b>Unavailable</b>
        </span>
        <Link href="/admin/domains?status=verified" className="rounded-chip border border-line bg-white px-3 py-2 hover:bg-paper">
          Ownership confirmed, not active: <b>{waiting}</b>
        </Link>
      </div>
      <p className="rounded-chip bg-amber-soft px-3 py-2 text-sm text-amber-dark">
        Custom-domain provisioning is off on AdminBolt: adding, verifying and activating a domain answer 503, and the daily ownership re-check does
        not run. Existing rows below are preserved exactly as stored; disable, re-enable and delete still work. See docs/custom-domains-adminbolt.md.
      </p>

      <form method="get" className="flex flex-wrap items-end gap-3 text-sm">
        <input name="q" defaultValue={q} placeholder="Search domain" className="rounded-chip border border-line px-3 py-2" />
        <select name="status" defaultValue={status ?? ""} className="rounded-chip border border-line bg-white px-3 py-2">
          <option value="">All statuses</option>
          {STATUSES.map((s) => (
            <option key={s} value={s}>
              {s}
            </option>
          ))}
        </select>
        <button className="rounded-chip border border-line bg-white px-3 py-2 hover:bg-paper">Filter</button>
      </form>

      <div className="overflow-x-auto rounded-chip border border-line bg-white">
        <table className="w-full text-left text-sm">
          <thead className="border-b border-line text-xs text-muted">
            <tr>
              <th className="px-4 py-2">Domain</th>
              <th className="px-4 py-2">Owner</th>
              <th className="px-4 py-2">Status</th>
              <th className="px-4 py-2">Added</th>
              <th className="px-4 py-2" />
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 && (
              <tr>
                <td colSpan={5} className="px-4 py-6 text-center text-muted">
                  No custom domains.
                </td>
              </tr>
            )}
            {rows.map((r) => {
              const o = ownerMap.get(r.user_id);
              return (
                <tr key={r.id} className="border-b border-line align-top last:border-0">
                  <td className="px-4 py-3">
                    <span className="break-all font-mono text-xs">{r.hostname}</span>
                    {r.last_error && r.status !== "active" && <div className="mt-1 max-w-xs text-xs text-muted">{r.last_error}</div>}
                    {r.disabled_note && <div className="mt-1 text-xs text-red-700">Note: {r.disabled_note}</div>}
                    {(r.recheck_failures > 0 || r.last_recheck_at) && (
                      <div className={`mt-1 text-xs ${r.recheck_failures > 0 ? "text-amber-700" : "text-muted"}`}>
                        Ownership re-check: {r.last_recheck_at ? new Date(r.last_recheck_at).toLocaleDateString("en-GB") : "not yet"}
                        {r.recheck_failures > 0 ? ` · ${r.recheck_failures} miss${r.recheck_failures === 1 ? "" : "es"} in a row` : " · ok"}
                      </div>
                    )}
                  </td>
                  <td className="px-4 py-3 text-xs">{o?.full_name || o?.email || r.user_id.slice(0, 8)}</td>
                  <td className="px-4 py-3 text-xs">{r.status}</td>
                  <td className="px-4 py-3 text-xs text-muted">{new Date(r.created_at).toLocaleDateString("en-GB")}</td>
                  <td className="px-4 py-3">
                    <AdminDomainActions id={r.id} status={r.status} />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <Pagination currentPage={page} totalPages={totalPages} basePath="/admin/domains" params={{ q: q || undefined, status }} />
    </div>
  );
}
