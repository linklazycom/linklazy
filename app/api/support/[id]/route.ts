import { NextResponse } from "next/server";
import { timingSafeEqual } from "node:crypto";
import { asc, eq } from "drizzle-orm";
import { z } from "zod";
import { sendEmail } from "@/lib/email";
import { getSiteSettings } from "@/lib/site-settings";
import { checkRateLimit, getRequestIp } from "@/lib/rate-limit";
import { getDb } from "@/lib/db/client";
import { supportTicketMessages, supportTickets } from "@/lib/db/schema";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const escapeHtml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function tokensMatch(expected: string | null, given: string): boolean {
  if (!expected) return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(given);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Batch C: PG. Token compared in constant time and never returned. */
async function getTicketByToken(id: string, token: string) {
  if (!UUID_RE.test(id)) return null;
  const [ticket] = await getDb().select({
    id: supportTickets.id, name: supportTickets.name, subject: supportTickets.subject,
    status: supportTickets.status, accessToken: supportTickets.accessToken, createdAt: supportTickets.createdAt,
  }).from(supportTickets).where(eq(supportTickets.id, id)).limit(1);
  if (!ticket || !tokensMatch(ticket.accessToken, token)) return null;
  return ticket;
}

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const token = new URL(request.url).searchParams.get("token");
  if (!token) return NextResponse.json({ error: "Missing token" }, { status: 401 });
  const { allowed } = await checkRateLimit("support_view", getRequestIp(request), { max: 60, windowMinutes: 10 });
  if (!allowed) return NextResponse.json({ error: "Too many requests. Please try again later." }, { status: 429 });
  try {
    const ticket = await getTicketByToken(id, token);
    if (!ticket) return NextResponse.json({ error: "Ticket not found" }, { status: 404 });
    const messages = await getDb().select({
      id: supportTicketMessages.id, sender_type: supportTicketMessages.senderType,
      sender_name: supportTicketMessages.senderName, body: supportTicketMessages.body,
      created_at: supportTicketMessages.createdAt,
    }).from(supportTicketMessages).where(eq(supportTicketMessages.ticketId, id))
      .orderBy(asc(supportTicketMessages.createdAt));
    return NextResponse.json({
      // Display fields only: no access token, no email.
      ticket: { id: ticket.id, name: ticket.name, subject: ticket.subject, status: ticket.status, created_at: ticket.createdAt.toISOString() },
      messages: messages.map((m) => ({ ...m, created_at: m.created_at.toISOString() })),
    }, { headers: { "Cache-Control": "no-store" } });
  } catch {
    return NextResponse.json({ error: "Could not load this ticket." }, { status: 500 });
  }
}

const replySchema = z.object({ token: z.string().min(1).max(200), message: z.string().trim().min(1).max(3000) });

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { allowed } = await checkRateLimit("support_reply", getRequestIp(request), { max: 10, windowMinutes: 60 });
  if (!allowed) return NextResponse.json({ error: "Too many replies sent. Please try again later." }, { status: 429 });
  const parsed = replySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: parsed.error.flatten().fieldErrors }, { status: 400 });
  let ticket;
  try {
    ticket = await getTicketByToken(id, parsed.data.token);
    if (!ticket) return NextResponse.json({ error: "Ticket not found" }, { status: 404 });
    const t = ticket;
    await getDb().transaction(async (tx) => {
      if (t.status !== "open") await tx.update(supportTickets).set({ status: "open", updatedAt: new Date() }).where(eq(supportTickets.id, id));
      await tx.insert(supportTicketMessages).values({ ticketId: id, senderType: "user", senderName: t.name, body: parsed.data.message });
    });
  } catch {
    return NextResponse.json({ error: "Could not send your reply." }, { status: 500 });
  }
  const settings = await getSiteSettings();
  const adminEmail = settings.contact_email as string;
  if (adminEmail) {
    await sendEmail({
      to: adminEmail,
      subject: `New reply on ticket: ${ticket.subject}`,
      html: `<p><strong>${escapeHtml(ticket.name)}</strong> replied:</p><p>${escapeHtml(parsed.data.message).replace(/\n/g, "<br/>")}</p><p><a href="${process.env.NEXT_PUBLIC_SITE_URL ?? ""}/admin/support/${id}">View in admin</a></p>`,
    });
  }
  return NextResponse.json({ ok: true });
}
