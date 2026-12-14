import { NextResponse } from "next/server";
import { z } from "zod";
import { requireAdmin } from "@/lib/require-admin";
import { sendEmail } from "@/lib/email";

const replySchema = z.object({
  message: z.string().trim().min(1).max(3000),
  close: z.boolean().optional(),
});

const escapeHtml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/**
 * Admin support reply (Batch D part 3: AdminBolt PostgreSQL only, 503
 * with no DATABASE_URL). adminSupportReplyPg re-checks the acting admin
 * (role, not banned/suspended) inside the transaction, locks the
 * ticket FOR UPDATE, and commits the message and the status change
 * together. The guest access token is used only in the customer's own
 * email link — never in this response.
 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const admin = await requireAdmin();
  if ("error" in admin) return NextResponse.json({ error: admin.error.message }, { status: admin.error.status });
  if (!process.env.DATABASE_URL) {
    return NextResponse.json({ error: "Support replies are temporarily unavailable." }, { status: 503 });
  }
  const { id } = await params;
  if (!z.string().uuid().safeParse(id).success) {
    return NextResponse.json({ error: "Ticket not found" }, { status: 404 });
  }
  const parsed = replySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.flatten().fieldErrors }, { status: 400 });
  }

  const { adminSupportReplyPg, MoneyError } = await import("@/lib/db/admin-money");
  let ticket;
  try {
    ticket = await adminSupportReplyPg({
      adminId: admin.adminId,
      ticketId: id,
      message: parsed.data.message,
      close: parsed.data.close,
    });
  } catch (err) {
    if (err instanceof MoneyError) return NextResponse.json({ error: err.message }, { status: err.status });
    return NextResponse.json({ error: "Could not send this reply. Please try again." }, { status: 500 });
  }

  // No inbound-email handler exists — a reply to this email address goes
  // nowhere, so the message can't tell the customer to "reply to this
  // email" (it used to, which silently swallowed any reply they sent).
  // Logged-in ticket owners land on their dashboard thread; guests need
  // the token link since that's their only way back in. Best effort:
  // the reply is already committed, so a mail failure is not a 500.
  const ticketUrl = ticket.userId
    ? `${process.env.NEXT_PUBLIC_SITE_URL ?? ""}/dashboard/support/${id}`
    : `${process.env.NEXT_PUBLIC_SITE_URL ?? ""}/support/${id}?token=${encodeURIComponent(ticket.accessToken)}`;

  await sendEmail({
    to: ticket.email,
    subject: `Re: ${ticket.subject}`,
    html: `<p>${escapeHtml(parsed.data.message).replace(/\n/g, "<br/>")}</p><p style="color:#6B7280;font-size:12px;margin-top:16px;"><a href="${ticketUrl}">View and reply on our support page</a> — replies to this email address aren't monitored.</p>`,
  });

  return NextResponse.json({ ok: true });
}
