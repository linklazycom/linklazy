import { getGuardUser } from "@/lib/auth/guard";
import { CaseStudyForm } from "@/components/dashboard/case-study-form";

export default async function NewCaseStudyPage() {
  // Batch D: no data read here, but re-check the PG admin role anyway —
  // the layout refuses banned admins, not suspended ones. Creating the
  // study keeps its existing admin API route.
  const { user } = await getGuardUser();
  if (!user || user.role !== "admin" || user.isBanned || user.isSuspended) return null;

  return (
    <div>
      <h1 className="mb-6 font-display text-2xl font-medium">New case study</h1>
      <CaseStudyForm />
    </div>
  );
}
