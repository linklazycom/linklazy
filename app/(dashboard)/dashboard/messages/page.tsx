import Link from "next/link";
import { MetricChip } from "@/components/ui/metric-chip";
import { getGuardUser } from "@/lib/auth/guard";
import { dbMessagesInbox } from "@/lib/db/queries/dashboard-pages";

export default async function MessagesInboxPage() {
  const { user } = await getGuardUser();
  if (!user) return null;

  // PG read: orders the user is a party to that have at least one
  // message, with the latest message and their own unread flag.
  const conversations = await dbMessagesInbox(user);

  return (
    <div>
      <h1 className="mb-6 font-display text-2xl font-medium">Messages</h1>

      {!conversations.length && (
        <p className="text-muted">
          No conversations yet — messages tied to an order will show up here.
        </p>
      )}

      <div className="space-y-3">
        {conversations.map((o) => {
          const last = o.last;
          const isUnread = o.unread;
          const domain = o.domain;

          return (
            <Link
              key={o.id}
              href={`/dashboard/messages/${o.id}`}
              className={`block rounded-chip border p-4 hover:border-brand-violet ${
                isUnread ? "border-brand-violet/40 bg-brand-soft" : "border-line bg-white"
              }`}
            >
              <div className="mb-1 flex items-center justify-between">
                <span className="font-medium">{domain ?? "Order conversation"}</span>
                <div className="flex items-center gap-2">
                  {isUnread && <span className="h-2 w-2 rounded-full bg-brand-violet" />}
                  <MetricChip label="Order" value={o.status} />
                </div>
              </div>
              <p className="truncate text-sm text-muted">{last.body}</p>
              <p className="mt-1 text-[11px] text-muted">
                {new Date(last.created_at).toLocaleString()}
              </p>
            </Link>
          );
        })}
      </div>
    </div>
  );
}
