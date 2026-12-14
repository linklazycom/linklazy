import { notFound } from "next/navigation";
import { getGuardUser } from "@/lib/auth/guard";
import { CaseStudyForm } from "@/components/dashboard/case-study-form";

export default async function EditCaseStudyPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const { user } = await getGuardUser();
  if (!user) notFound();

  // Batch D: AdminBolt PG only (lazy import), no legacy fallback. A
  // malformed id, a missing row and a banned/suspended/non-admin
  // viewer are all the same 404.
  const { dbAdminCaseStudy } = await import("@/lib/db/queries/admin-pages");
  const study = await dbAdminCaseStudy(user, id);

  if (!study) notFound();

  return (
    <div>
      <h1 className="mb-6 font-display text-2xl font-medium">Edit case study</h1>
      <CaseStudyForm
        initial={{
          id: study.id,
          slug: study.slug,
          title: study.title,
          summary: study.summary,
          content: study.content,
          metric_before: study.metric_before ?? "",
          metric_after: study.metric_after ?? "",
          published: study.published,
        }}
      />
    </div>
  );
}
