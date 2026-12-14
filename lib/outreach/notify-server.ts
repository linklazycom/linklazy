import { inArray } from "drizzle-orm";
import { getDb } from "@/lib/db/client";
import { siteSettings } from "@/lib/db/schema";
import { sendEmail } from "@/lib/email";
import { BUSINESS } from "@/lib/business";
import type { TicketKind } from "@/lib/outreach/reply";
import { OUTREACH_NOTIFY_KEY, buildReplyNoticeEmail, isNotifyOn } from "@/lib/outreach/notify";

/** Best effort: tells the admin about a new reply. Returns whether an email went out. Never throws. */
export async function notifyAdminOfReply(
  input: { email: string; subject?: string | null; preview?: string | null; kind: TicketKind; ticketId: string }
): Promise<boolean> {
  try {
    if (input.kind === "auto_reply") return false;
    const rows = await getDb().select({ key: siteSettings.key, value: siteSettings.value }).from(siteSettings)
      .where(inArray(siteSettings.key, [OUTREACH_NOTIFY_KEY, "contact_email"]));
    const settings = new Map(rows.map((r) => [r.key, r.value]));
    if (!isNotifyOn(settings.get(OUTREACH_NOTIFY_KEY))) return false;
    // Same default lib/site-settings.ts merges, read from PG directly.
    const to = settings.get("contact_email") ?? BUSINESS.email;
    if (typeof to !== "string" || !to.includes("@")) return false;
    const mail = buildReplyNoticeEmail({ ...input, siteUrl: process.env.NEXT_PUBLIC_SITE_URL ?? "https://linklazy.com" });
    return (await sendEmail({ to, subject: mail.subject, html: mail.html })).ok;
  } catch {
    return false;
  }
}
