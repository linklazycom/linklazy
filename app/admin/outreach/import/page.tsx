import Link from "next/link";
import { getGuardUser } from "@/lib/auth/guard";
import { outreachViewerOk } from "@/lib/outreach/db-server";
import { OutreachImportForm } from "@/components/admin/outreach/import-form";

export const metadata = { title: "Admin · Import outreach contacts" };

export const dynamic = "force-dynamic";

export default async function AdminOutreachImportPage() {
  const { user } = await getGuardUser();
  if (!user || !(await outreachViewerOk(user))) return null;
  return (
    <div className="max-w-3xl space-y-4">
      <Link href="/admin/outreach" className="text-sm text-muted underline">← Outreach</Link>
      <h1 className="font-display text-2xl font-medium">Import contacts</h1>
      <p className="text-sm text-muted">
        Up to 5000 rows per file. Always press &quot;Check the file&quot; first: it shows what would be added and why rows are skipped, and saves nothing. Invalid, duplicate and do-not-email addresses are skipped automatically. People in the EU/EEA, UK and Switzerland, and lists you bought or collected, are imported as <strong>held</strong>.
      </p>
      <OutreachImportForm />
    </div>
  );
}
