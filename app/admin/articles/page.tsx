import Link from "next/link";
import { getGuardUser } from "@/lib/auth/guard";
import { Button } from "@/components/ui/button";
import { MetricChip } from "@/components/ui/metric-chip";

export default async function AdminArticlesPage() {
  const { user } = await getGuardUser();
  if (!user) return null;

  // Batch E4c: AdminBolt PG only (lazy import), no legacy fallback. The
  // query re-checks the admin role in PG and refuses banned/suspended
  // admins, on top of the admin layout gate.
  const { dbAdminArticles } = await import("@/lib/db/articles-tools");
  const articles = await dbAdminArticles(user);
  if (!articles) return null;

  return (
    <div>
      <div className="mb-6 flex items-center justify-between">
        <h1 className="font-display text-2xl font-medium">Blog articles</h1>
        <Link href="/admin/articles/new">
          <Button>New article</Button>
        </Link>
      </div>

      <Link
        href="/admin/articles/categorize"
        className="mb-6 inline-block text-sm text-brand-blue underline"
      >
        Bulk-categorize old articles →
      </Link>

      <div className="space-y-3">
        {articles?.map((article) => (
          <Link
            key={article.id}
            href={`/admin/articles/${article.id}`}
            className="block rounded-chip border border-line bg-white p-4 hover:border-ink"
          >
            <div className="mb-1 flex items-center justify-between">
              <span className="font-medium">{article.title}</span>
              <div className="flex gap-2">
                <MetricChip label="Category" value={article.category ?? "General"} />
                <MetricChip
                  label="Status"
                  value={article.status}
                  tone={article.status === "published" ? "verified" : "price"}
                />
              </div>
            </div>
            <p className="text-xs text-muted">/blog/{article.slug}</p>
            {article.target_keyword && (
              <p className="mt-1 text-xs text-muted">Keyword: {article.target_keyword}</p>
            )}
          </Link>
        ))}
        {!articles?.length && <p className="text-muted">No articles yet.</p>}
      </div>
    </div>
  );
}
