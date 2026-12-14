import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { getGuardUser } from "@/lib/auth/guard";
import { sendEmail } from "@/lib/email";
import { getSiteSettings } from "@/lib/site-settings";
import { getDb } from "@/lib/db/client";
import { supportTicketMessages, supportTickets } from "@/lib/db/schema";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const replySchema = z.object({ message: z.string().trim().min(1).max(3000) });
const escapeHtml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** Batch C: PG, explicit ownership (no RLS): only the ticket's account owner. */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const parsed = replySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: parsed.error.flatten().fieldErrors }, { status: 400 });
  const { user } = await getGuardUser();
  if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
  if (!UUID_RE.test(id)) return NextResponse.json({ error: "Ticket not found" }, { status: 404 });
  let ticket;
  try {
    [ticket] = await getDb().select({ id: supportTickets.id, name: supportTickets.name, subject: supportTickets.subject, status: supportTickets.status, userId: supportTickets.userId })
      .from(supportTickets).where(eq(supportTickets.id, id)).limit(1);
    if (!ticket || ticket.userId !== user.id) return NextResponse.json({ error: "Ticket not found" }, { status: 404 });
    const t = ticket;
    await getDb().transaction(async (tx) => {
      await tx.insert(supportTicketMessages).values({ ticketId: id, senderType: "user", senderName: t.name, body: parsed.data.message });
      if (t.status !== "open") await tx.update(supportTickets).set({ status: "open", updatedAt: new Date() }).where(eq(supportTickets.id, id));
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
