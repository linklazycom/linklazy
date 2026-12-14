import { getGuardUser } from "@/lib/auth/guard";
import { ArticleForm } from "@/components/admin/article-form";
import { notFound } from "next/navigation";

export default async function EditArticlePage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const { user } = await getGuardUser();
  if (!user) return null;

  // Batch E4c: AdminBolt PG only (lazy import), explicit field allowlist
  // instead of the old select("*"), admin role re-checked in PG.
  // Ineligible, malformed and missing all answer 404 alike.
  const { dbAdminArticle } = await import("@/lib/db/articles-tools");
  const article = await dbAdminArticle(user, id);

  if (!article) notFound();

  return (
    <div>
      <h1 className="mb-6 font-display text-2xl font-medium">Edit article</h1>
      <ArticleForm
        initial={{
          id: article.id,
          title: article.title,
          slug: article.slug,
          meta_description: article.meta_description ?? "",
          target_keyword: article.target_keyword ?? "",
          category: article.category ?? "General",
          content: article.content,
          status: article.status,
        }}
      />
    </div>
  );
}
