import { getGuardUser } from "@/lib/auth/guard";
import { BulkCategorizeClient } from "./client";

export default async function BulkCategorizePage() {
  const { user } = await getGuardUser();
  if (!user) return null;

  // Batch E4c: AdminBolt PG only (lazy import), no legacy fallback. The
  // query re-checks the admin role in PG and returns only articles still
  // on no category or the default "General" bucket.
  const { dbAdminUncategorizedArticles } = await import("@/lib/db/articles-tools");
  const articles = await dbAdminUncategorizedArticles(user);
  if (!articles) return null;

  return <BulkCategorizeClient initialArticles={articles} />;
}
