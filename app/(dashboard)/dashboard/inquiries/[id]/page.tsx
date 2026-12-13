import Link from "next/link";
import { notFound } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { InquiryChatWindow } from "@/components/inquiries/inquiry-chat-window";
import { getGuardUser } from "@/lib/auth/guard";

export default async function InquiryDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const supabase = await createClient();
  const { user } = await getGuardUser();
  if (!user) return null;

  const { data: inquiry } = await supabase
    .from("inquiries")
    .select("id, site_id, buyer_id, seller_id")
    .eq("id", id)
    .single();

  if (!inquiry || (inquiry.buyer_id !== user.id && inquiry.seller_id !== user.id)) {
    notFound();
  }

  // Read via sites_public so a buyer who has only sent an inquiry sees the
  // domain masked (the seller, as owner, sees it in full).
  const { data: siteRow } = await supabase
    .from("sites_public")
    .select("domain, niche")
    .eq("id", inquiry.site_id as string)
    .maybeSingle();
  const site = siteRow as { domain: string; niche: string } | null;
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
