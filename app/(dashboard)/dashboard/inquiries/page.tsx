import Link from "next/link";
import { getGuardUser } from "@/lib/auth/guard";
import { dbInquiriesInbox } from "@/lib/db/queries/dashboard-pages";

export default async function InquiriesInboxPage() {
  const { user } = await getGuardUser();
  if (!user) return null;

  // PG read, party-scoped. Domains follow the old sites_public rules:
  // masked for a buyer who hasn't unlocked or ordered the site, real
  // for the seller who owns it.
  const inquiries = await dbInquiriesInbox(user);

  return (
    <div>
      <h1 className="mb-2 font-display text-2xl font-medium">Pre-sale inquiries</h1>
      <p className="mb-6 text-sm text-muted">
        Questions asked before placing an order. Once an order exists, coordination moves to
        that order&apos;s chat instead.
      </p>

      {!inquiries?.length && (
        <p className="text-muted">
          No pre-sale conversations yet — use &quot;Message seller&quot; on any site&apos;s
          detail page to start one.
        </p>
      )}

      <div className="space-y-3">
        {inquiries?.map((inq) => {
          const role = inq.buyer_id === user.id ? "buyer" : "seller";
          const domain = inq.domain;
          return (
            <Link
              key={inq.id}
              href={`/dashboard/inquiries/${inq.id}`}
              className="flex items-center justify-between rounded-chip border border-line bg-white p-4 hover:border-ink"
            >
              <div>
                <span className="font-medium">{domain}</span>
                <span className="ml-2 text-xs capitalize text-muted">({role})</span>
              </div>
              <span className="text-xs text-muted">
                {new Date(inq.updated_at).toLocaleDateString()}
              </span>
            </Link>
          );
        })}
      </div>
    </div>
  );
}
