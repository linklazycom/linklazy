import Link from "next/link";
import { FolderKanban } from "lucide-react";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { getLinkLimits } from "@/lib/links/server";
import { getGuardUser } from "@/lib/auth/guard";

export const metadata = { title: "Projects" };

export default async function ProjectsPage() {
  const { user } = await getGuardUser();
  if (!user) return null;

  // Batch E2: own projects from AdminBolt PG (lazy import), every table
  // scoped by user_id; no legacy fallback.
  const { dbOwnProjects } = await import("@/lib/projects/queries");
  const [{ list, paused, kwCount, linkCount }, limits] = await Promise.all([dbOwnProjects(user.id), getLinkLimits()]);

  const isAdmin = user.role === "admin";
  const max = limits.project_max_per_user;
  const canCreate = isAdmin || (max > 0 && list.length < max);

  return (
    <div className="max-w-3xl space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="font-display text-2xl font-medium">Projects</h1>
          <p className="text-sm text-muted">
            One project per website you promote. Keep its niche, keywords and competitors in one place.
            {isAdmin ? ` ${list.length} projects.` : max > 0 ? ` ${list.length} of ${max} used.` : ""}
          </p>
        </div>
        {canCreate && (
          <Link href="/dashboard/projects/new">
            <Button size="sm" type="button">
              New project
            </Button>
          </Link>
        )}
      </div>

      {max === 0 && !isAdmin ? (
        <p className="rounded-chip border border-line bg-white p-4 text-sm text-muted">Projects are not available right now.</p>
      ) : list.length === 0 ? (
        <EmptyState
          icon={FolderKanban}
          title="No projects yet"
          description="Add the website you want to promote to get started."
          action={
            <Link href="/dashboard/projects/new">
              <Button size="sm" type="button">
                Create your first project
              </Button>
            </Link>
          }
        />
      ) : (
        <div className="space-y-3">
          {list.map((p) => (
            <Link key={p.id} href={`/dashboard/projects/${p.id}`} className="block rounded-chip border border-line bg-white p-4 transition-colors hover:bg-paper">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="font-medium">{p.name}{paused.has(p.id) && <span className="ml-2 rounded-chip bg-amber-100 px-2 py-0.5 text-xs font-normal text-amber-900">Paused</span>}</p>
                  <p className="break-all font-mono text-xs text-brand-violet">{p.canonical_url}</p>
                  <p className="mt-1 text-xs text-muted">
                    {[p.niche, p.country, p.language].filter(Boolean).join(" · ") || "No niche, country or language set"}
                  </p>
                </div>
                <div className="text-right text-xs text-muted">
                  <p>
                    {kwCount.get(p.id) ?? 0} keyword{(kwCount.get(p.id) ?? 0) === 1 ? "" : "s"}
                  </p>
                  <p>
                    {linkCount.get(p.id) ?? 0} short link{(linkCount.get(p.id) ?? 0) === 1 ? "" : "s"}
                  </p>
                </div>
              </div>
            </Link>
          ))}
        </div>
      )}
    </div>
  );
}
