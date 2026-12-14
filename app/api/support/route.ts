import { NextResponse } from "next/server";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { getGuardUser } from "@/lib/auth/guard";
import { sendEmail } from "@/lib/email";
import { getSiteSettings } from "@/lib/site-settings";
import { checkRateLimit, getRequestIp } from "@/lib/rate-limit";
import { getDb } from "@/lib/db/client";
import { supportTicketMessages, supportTickets } from "@/lib/db/schema";

const ticketSchema = z.object({
  name: z.string().trim().min(1).max(200),
  email: z.string().trim().email(),
  subject: z.string().trim().min(1).max(200),
  message: z.string().trim().min(1).max(3000),
});

const escapeHtml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/**
 * Batch C: guest + signed-in tickets on PG, ticket and first message in one
 * transaction. The guest access token goes only to the ticket creator
 * (response + their confirmation email); the admin notification carries
 * the admin-panel link, never the token.
 */
export async function POST(request: Request) {
  const { allowed } = await checkRateLimit("support_ticket", getRequestIp(request), { max: 5, windowMinutes: 60 });
  if (!allowed) return NextResponse.json({ error: "Too many tickets submitted. Please try again later." }, { status: 429 });
  const parsed = ticketSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: parsed.error.flatten().fieldErrors }, { status: 400 });
  const { name, email, subject, message } = parsed.data;
  const { user } = await getGuardUser();

  let ticket: { id: string; accessToken: string };
  try {
    ticket = await getDb().transaction(async (tx) => {
      const [created] = await tx.insert(supportTickets).values({
        name, email, subject,
        userId: user?.id ?? null,
        // Same 32-hex shape as the old DB default, generated here so the
        // route does not depend on a Supabase extensions-schema default.
        accessToken: randomBytes(16).toString("hex"),
      }).returning({ id: supportTickets.id, accessToken: supportTickets.accessToken });
      await tx.insert(supportTicketMessages).values({ ticketId: created.id, senderType: "user", senderName: name, body: message });
      return created;
    });
  } catch {
    return NextResponse.json({ error: "Could not create ticket" }, { status: 500 });
  }

  const settings = await getSiteSettings();
  const adminEmail = settings.contact_email as string;
  if (adminEmail) {
    await sendEmail({
      to: adminEmail,
      subject: `New support ticket: ${subject}`,
      html: `<p><strong>${escapeHtml(name)}</strong> (${escapeHtml(email)}) opened a new ticket:</p><p>${escapeHtml(message).replace(/\n/g, "<br/>")}</p><p><a href="${process.env.NEXT_PUBLIC_SITE_URL ?? ""}/admin/support/${ticket.id}">View in admin</a></p>`,
    });
  }
  const ticketUrl = `${process.env.NEXT_PUBLIC_SITE_URL ?? ""}/support/${ticket.id}?token=${encodeURIComponent(ticket.accessToken)}`;
  await sendEmail({
    to: email,
    subject: `We got your message: ${subject}`,
    html: `<p>Hi ${escapeHtml(name)},</p><p>Thanks for reaching out — we've received your message and will reply soon.</p><p><a href="${ticketUrl}">View your ticket</a> any time to check for a reply. Save this link — it's the only way to get back to this conversation.</p>`,
  });
  return NextResponse.json({ id: ticket.id, access_token: ticket.accessToken });
}
