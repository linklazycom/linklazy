import { notFound, redirect } from "next/navigation";
import { getGuardUser } from "@/lib/auth/guard";
import { MetricChip } from "@/components/ui/metric-chip";
import { AdminReplyForm } from "@/components/support/admin-reply-form";

export default async function AdminTicketPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const { user } = await getGuardUser();
  if (!user) redirect("/login?next=/admin");
  const { dbAdminSupportTicket, isActiveAdminPg } = await import("@/lib/db/queries/admin-core");
  if (!(await isActiveAdminPg(user))) redirect("/dashboard");
  const data = await dbAdminSupportTicket(user, id);
  if (!data) notFound();
  const { ticket, messages } = data;

  return (
    <div className="max-w-2xl">
      <div className="mb-6 flex items-center justify-between">
        <div>
          <h1 className="font-display text-2xl font-medium">{ticket.subject}</h1>
          <p className="text-sm text-muted">
            {ticket.name} — {ticket.email}
          </p>
        </div>
        <MetricChip
          label="Status"
          value={ticket.status}
          tone={ticket.status === "open" ? "price" : ticket.status === "closed" ? "verified" : "default"}
        />
      </div>

      <div className="mb-6 flex flex-col gap-4">
        {messages?.map((m) => (
          <div
            key={m.id}
            className={`rounded-chip border p-4 ${
              m.sender_type === "admin"
                ? "border-brand-violet/30 bg-brand-soft"
                : "border-line bg-white"
            }`}
          >
            <div className="mb-1 flex items-center justify-between text-xs text-muted">
              <span className="font-medium text-ink">{m.sender_name}</span>
              <span>{new Date(m.created_at).toLocaleString()}</span>
            </div>
            <p className="whitespace-pre-wrap text-sm text-ink">{m.body}</p>
          </div>
        ))}
        {!messages?.length && <p className="text-muted">No messages.</p>}
      </div>

      <AdminReplyForm ticketId={ticket.id} />
    </div>
  );
}
