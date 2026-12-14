import Link from "next/link";
import { notFound } from "next/navigation";
import { InquiryChatWindow } from "@/components/inquiries/inquiry-chat-window";
import { getGuardUser } from "@/lib/auth/guard";
import { dbInquiryDetail } from "@/lib/db/queries/dashboard-pages";

export default async function InquiryDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const { user } = await getGuardUser();
  if (!user) return null;

  // PG read with the party check in the query itself (buyer or seller
  // only), and the old sites_public domain rules: a buyer who has only
  // sent an inquiry sees the domain masked (the seller, as owner, sees
  // it in full). The chat window itself is still Batch F (realtime).
  const inquiry = await dbInquiryDetail(id, user);
  if (!inquiry) notFound();
  const site = inquiry.site;
  const role = inquiry.buyer_id === user.id ? "buyer" : "seller";

  return (
    <div className="max-w-xl">
      <Link href="/dashboard/inquiries" className="mb-4 inline-block text-sm text-muted underline">
        ← All inquiries
      </Link>
      <h1 className="mb-1 font-display text-2xl font-medium">{site?.domain ?? "Site"}</h1>
      <p className="mb-6 text-sm text-muted">
        {site?.niche} · you&apos;re the {role} in this conversation
      </p>
      <InquiryChatWindow inquiryId={inquiry.id} userId={user.id} />
      {role === "buyer" && (
        <Link href={`/dashboard/browse/${inquiry.site_id}`} className="mt-4 inline-block text-sm text-brand-blue underline">
          View site & place an order →
        </Link>
      )}
    </div>
  );
}
