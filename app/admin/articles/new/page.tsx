import { getGuardUser } from "@/lib/auth/guard";
import { ArticleForm } from "@/components/admin/article-form";

export default async function NewArticlePage() {
  // Batch E4c: no data read here, but re-check the admin role anyway —
  // the layout refuses banned admins, not suspended ones. Creating the
  // article keeps its admin API route, which re-checks in PG again.
  const { user } = await getGuardUser();
  if (!user || user.role !== "admin" || user.isBanned || user.isSuspended) return null;

  return (
    <div>
      <h1 className="mb-6 font-display text-2xl font-medium">New article</h1>
      <ArticleForm />
    </div>
  );
}
