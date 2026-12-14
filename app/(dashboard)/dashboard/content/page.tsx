import Link from "next/link";
import { ContentStudio, type StudioDoc } from "@/components/content/studio";
import { ContentDeleteButton } from "@/components/content/delete-button";
import { KIND_DEFS, isContentKind } from "@/lib/content/kinds";
import { isUuid } from "@/lib/content/documents";
import { parseStudioPrefill } from "@/lib/content/prefill";
import { getGuardUser } from "@/lib/auth/guard";

export const metadata = { title: "AI Content Studio" };

export default async function ContentStudioPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const docParam = typeof sp.doc === "string" ? sp.doc : undefined;
  const { user } = await getGuardUser();
  if (!user || user.isBanned || user.isSuspended) return null;

  // Batch E4a: PostgreSQL, own projects/documents only.
  const { getContentStudioPg } = await import("@/lib/db/usage-content");
  const { projects, docs, initialDoc: opened } = await getContentStudioPg(user.id, docParam && isUuid(docParam) ? docParam : undefined);

  let initialDoc: StudioDoc | null = null;
  if (opened && isContentKind(opened.kind)) {
    initialDoc = { id: opened.id, kind: opened.kind, title: opened.title, body: opened.body, project_id: opened.project_id };
  }

  // An opened saved document wins; otherwise an Opportunity Finder link can pre-fill an outreach email.
  const prefill = initialDoc ? null : parseStudioPrefill(sp, projects.map((p) => p.id));

  return (
    <div className="max-w-3xl space-y-8">
      <div>
        <h1 className="font-display text-2xl font-medium">AI Content Studio</h1>
        <p className="text-sm text-muted">Draft outreach emails, bios, article ideas, outlines, titles and more. You edit, you publish: nothing is posted or sent for you.</p>
      </div>

      <ContentStudio key={initialDoc?.id ?? (prefill ? `prefill-${prefill.values.recipient ?? ""}` : "new")} projects={projects} initialDoc={initialDoc} prefill={prefill} />

      <section className="space-y-3">
        <h2 className="font-display text-lg font-medium">Saved documents</h2>
        {docs.length === 0 ? (
          <p className="rounded-chip border border-line bg-white p-4 text-sm text-muted">Nothing saved yet. Write a draft above, edit it and press Save.</p>
        ) : (
          <ul className="divide-y divide-line rounded-chip border border-line bg-white">
            {docs.map((d) => (
              <li key={d.id} className="flex flex-wrap items-center justify-between gap-2 p-3 text-sm">
                <div>
                  <Link href={`/dashboard/content?doc=${d.id}`} className="font-medium underline">
                    {d.title}
                  </Link>
                  <p className="text-xs text-muted">
                    {isContentKind(d.kind) ? KIND_DEFS[d.kind].label : d.kind} · {new Date(d.updated_at).toISOString().slice(0, 10)}
                  </p>
                </div>
                <ContentDeleteButton id={d.id} />
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
