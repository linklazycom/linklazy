"use client";

import { Suspense, useEffect, useState } from "react";
import { useParams, useSearchParams } from "next/navigation";
import { Button } from "@/components/ui/button";
import { MetricChip } from "@/components/ui/metric-chip";

type Message = {
  id: string;
  sender_type: "user" | "admin";
  sender_name: string;
  body: string;
  created_at: string;
};

type Ticket = {
  id: string;
  name: string;
  subject: string;
  status: "open" | "replied" | "closed";
  created_at: string;
};

function TicketThread() {
  const { id } = useParams<{ id: string }>();
  const searchParams = useSearchParams();
  const token = searchParams.get("token") ?? "";

  const [ticket, setTicket] = useState<Ticket | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [loading, setLoading] = useState(true);
  const [reply, setReply] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [replyError, setReplyError] = useState<string | null>(null);

  // Access stays exactly as before (Batch B): the ticket id plus its
  // secret token from the link, checked server-side by /api/support/[id]
  // (that route's database move is Batch C). No ticket data is read here
  // directly, and a link without a token shows the invalid-link message
  // instead of loading forever.
  async function load() {
    try {
      const res = await fetch(
        `/api/support/${encodeURIComponent(id)}?token=${encodeURIComponent(token)}`,
        { cache: "no-store" }
      );
      if (!res.ok) {
        setError("This ticket link is invalid or has expired.");
        return;
      }
      const data = await res.json();
      if (!data?.ticket) {
        setError("This ticket link is invalid or has expired.");
        return;
      }
      // Keep only display fields in client state: the Batch C route's
      // ticket payload may also carry the access token and email, and
      // neither belongs in the UI.
      setTicket({
        id: data.ticket.id,
        name: data.ticket.name,
        subject: data.ticket.subject,
        status: data.ticket.status,
        created_at: data.ticket.created_at,
      });
      setMessages(
        Array.isArray(data.messages)
          ? data.messages.map((m: Message) => ({
              id: m.id,
              sender_type: m.sender_type,
              sender_name: m.sender_name,
              body: m.body,
              created_at: m.created_at,
            }))
          : []
      );
    } catch {
      setError("This ticket could not be loaded. Please try again.");
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    if (id && token && id.length <= 100 && token.length <= 200) load();
    else {
      setError("This ticket link is invalid or has expired.");
      setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, token]);

  async function handleReply(e: React.FormEvent) {
    e.preventDefault();
    const message = reply.trim();
    if (!message || message.length > 3000) return;
    setSending(true);
    setReplyError(null);
    try {
      const res = await fetch(`/api/support/${encodeURIComponent(id)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token, message }),
      });
      if (res.ok) {
        setReply("");
        await load();
      } else {
        // Never surface the server's error body to the visitor.
        setReplyError("Your reply could not be sent. Please try again.");
      }
    } catch {
      setReplyError("Your reply could not be sent. Please try again.");
    } finally {
      setSending(false);
    }
  }

  if (loading) return <main className="mx-auto max-w-2xl px-6 py-16 text-sm text-muted">Loading…</main>;

  if (error || !ticket) {
    return (
      <main className="mx-auto max-w-2xl px-6 py-16">
        <p className="text-sm text-red-600">{error ?? "Ticket not found."}</p>
      </main>
    );
  }

  const statusTone = ticket.status === "closed" ? "verified" : ticket.status === "open" ? "price" : undefined;

  return (
    <main className="mx-auto max-w-2xl px-6 py-16">
      <div className="mb-6 flex items-center justify-between">
        <h1 className="font-display text-2xl font-medium">{ticket.subject}</h1>
        <MetricChip label="Status" value={ticket.status} tone={statusTone} />
      </div>

      <div className="mb-6 flex flex-col gap-4">
        {messages.map((m) => (
          <div
            key={m.id}
            className={`rounded-chip border p-4 ${
              m.sender_type === "admin"
                ? "border-brand-violet/30 bg-brand-soft"
                : "border-line bg-white"
            }`}
          >
            <div className="mb-1 flex items-center justify-between text-xs text-muted">
              <span className="font-medium text-ink">
                {m.sender_type === "admin" ? "LinkLazy Support" : m.sender_name}
              </span>
              <span>{new Date(m.created_at).toLocaleString()}</span>
            </div>
            <p className="whitespace-pre-wrap text-sm text-ink">{m.body}</p>
          </div>
        ))}
      </div>

      {ticket.status === "closed" && (
        <p className="mb-3 text-xs text-muted">
          This ticket is closed. Sending a reply will automatically reopen it.
        </p>
      )}
      <form onSubmit={handleReply} className="rounded-chip border border-line bg-white p-4">
        <label htmlFor="reply" className="mb-1 block text-sm text-muted">
          Add a reply
        </label>
        <textarea
          id="reply"
          rows={4}
          maxLength={3000}
          value={reply}
          onChange={(e) => setReply(e.target.value)}
          className="mb-3 w-full rounded-chip border border-line px-3 py-2 text-sm outline-none focus:border-signal"
        />
        {replyError && <p className="mb-3 text-sm text-red-600">{replyError}</p>}
        <Button type="submit" disabled={sending}>
          {sending ? "Sending…" : "Send reply"}
        </Button>
      </form>
    </main>
  );
}

// FIX: useSearchParams() must be wrapped in <Suspense> in Next.js App
// Router — same issue as /register. Logic moved into TicketThread above.
export default function TicketThreadPage() {
  return (
    <Suspense fallback={<main className="mx-auto max-w-2xl px-6 py-16 text-sm text-muted">Loading…</main>}>
      <TicketThread />
    </Suspense>
  );
}
