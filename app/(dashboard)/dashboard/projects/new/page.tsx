import Link from "next/link";
import { ProjectForm, EMPTY_PROJECT } from "@/components/projects/project-form";
import { getLinkLimits } from "@/lib/links/server";
import { getGuardUser } from "@/lib/auth/guard";

export const metadata = { title: "New project" };

export default async function NewProjectPage() {
  const { user } = await getGuardUser();
  if (!user) return null;

  const { dbOwnProjectCount } = await import("@/lib/projects/queries");
  const [limits, count] = await Promise.all([getLinkLimits(), dbOwnProjectCount(user.id)]);
  const isAdmin = user.role === "admin";
  const blocked = !isAdmin && (limits.project_max_per_user === 0 || count >= limits.project_max_per_user);

  return (
    <div className="max-w-3xl space-y-6">
      <div>
        <Link href="/dashboard/projects" className="text-sm text-muted underline">
          ← All projects
        </Link>
        <h1 className="mt-2 font-display text-2xl font-medium">New project</h1>
      </div>
      {blocked ? (
        <p className="rounded-chip border border-line bg-white p-4 text-sm text-muted">
          {limits.project_max_per_user === 0 ? "Projects are not available right now." : `You've reached your limit of ${limits.project_max_per_user} projects. Delete one to add another.`}
        </p>
      ) : (
        <ProjectForm mode="create" initial={EMPTY_PROJECT} maxKeywords={isAdmin ? 500 : limits.project_max_keywords} />
      )}
    </div>
  );
}
