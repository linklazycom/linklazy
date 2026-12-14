import Link from "next/link";
import { notFound } from "next/navigation";
import { getGuardUser } from "@/lib/auth/guard";
import { isOutreachUuid, outreachTicketPg, outreachViewerOk } from "@/lib/outreach/db-server";
import { TicketActions } from "@/components/admin/outreach/ticket-actions";
import { TICKET_KIND_LABELS, isTicketKind } from "@/lib/outreach/reply";
import { buildInboxLink } from "@/lib/outreach/notify";

export const metadata = { title: "Admin · Reply ticket" };
export const dynamic = "force-dynamic";

export default async function AdminOutreachTicketPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!isOutreachUuid(id)) notFound();
  const { user } = await getGuardUser();
  if (!user || !(await outreachViewerOk(user))) return null;
  const found = await outreachTicketPg(user.id, id);
  if (!found) notFound();
  const { ticket, messages, contact, suppressed } = found;
  const inboxLink = buildInboxLink(found.inboxTemplate, { conversationId: ticket.conversation_id ?? null, email: ticket.email });
  const campName = ticket.campaign_name ?? undefined;

  return (
    <div className="max-w-3xl space-y-5">
      <Link href="/admin/outreach/tickets" className="text-sm text-muted underline">← Replies</Link>
      <div>
        <h1 className="font-display text-2xl font-medium">{ticket.email}</h1>
        <p className="text-sm text-muted">
          {[contact?.full_name, contact?.company, contact?.country].filter(Boolean).join(" · ") || "No other details"}
          {contact?.website ? <> · <span>{contact.website}</span></> : null}
        </p>
        <p className="text-xs text-muted">
          Campaign: {campName ?? "—"} · {ticket.reply_count} repl{ticket.reply_count === 1 ? "y" : "ies"}
          {ticket.subject ? ` · subject: ${ticket.subject}` : ""}
          {isTicketKind(ticket.kind) && ticket.kind !== "reply" ? ` · looks like: ${TICKET_KIND_LABELS[ticket.kind]} (a guess)` : ""}
        </p>
        {ticket.conversation_id ? (
          <p className="text-xs text-muted">Saleshandy conversation id: <code>{ticket.conversation_id}</code> — open your Saleshandy inbox and search for this person to answer.</p>
        ) : null}
        {inboxLink && (
          <p className="mt-1 text-sm">
            <a href={inboxLink} target="_blank" rel="noopener noreferrer nofollow" className="underline">Open in Saleshandy ↗</a>
            <span className="ml-2 text-xs text-muted">(built from the link you saved on the Replies page)</span>
          </p>
        )}
        {suppressed && <p className="mt-1 text-xs text-red-700">This address is on the do-not-email list.</p>}
      </div>

      <section className="space-y-2">
        <h2 className="font-display text-lg font-medium">Conversation</h2>
        <ul className="space-y-2">
          {messages.map((m) => (
            <li key={m.id} className={`rounded-chip border border-line p-3 text-sm ${m.kind === "note" ? "bg-amber-50" : "bg-white"}`}>
              <p className="text-xs text-muted">{m.kind === "note" ? "Your note" : "Their reply"} · {String(m.created_at).slice(0, 16).replace("T", " ")}</p>
              <p className="mt-1 whitespace-pre-wrap">{m.body || "(Saleshandy did not include the text — read it in your Saleshandy inbox.)"}</p>
            </li>
          ))}
        </ul>
      </section>

      <TicketActions id={id} status={ticket.status} canStop={!suppressed} />
    </div>
  );
}
