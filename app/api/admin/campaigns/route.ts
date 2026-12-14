import { NextResponse } from "next/server";
import { z } from "zod";
import { requireAdmin } from "@/lib/require-admin";
import { sendEmail } from "@/lib/email";

/**
 * Splits the user base by role (buyer/seller/all) so admins can target
 * offers narrowly — e.g. a nudge to sellers only, or an announcement to
 * everyone. (Plan segmentation was dropped with subscription plans.)
 *
 * Batch D: PostgreSQL only. Recipients come from PG profiles +
 * better-auth emails (lib/db/admin-users.ts); the campaign row, final
 * counts and admin log are in lib/db/admin-content.ts, which re-checks
 * the admin in PG (banned/suspended refused) inside each write
 * transaction. Recipient selection is unchanged: role segment only.
 */

export async function GET() {
  const check = await requireAdmin();
  if ("error" in check) return NextResponse.json({ error: check.error.message }, { status: check.error.status });
  const db = await import("@/lib/db/admin-content");
  try {
    return NextResponse.json({ campaigns: await db.listCampaignsPg(check.adminId) });
  } catch (err) {
    if (err instanceof db.ContentError) return NextResponse.json({ error: err.message }, { status: err.status });
    return NextResponse.json({ error: "Could not load campaigns." }, { status: 500 });
  }
}

const sendSchema = z.object({
  subject: z.string().trim().min(1).max(200),
  html_body: z.string().trim().min(1).max(200000),
  segment_role: z.enum(["all", "buyer", "seller"]).default("all"),
  // If true, only counts recipients and returns without sending — used by
  // the admin UI to show "This will reach 214 users" before the real send.
  preview_only: z.boolean().optional(),
});

export async function POST(request: Request) {
  const check = await requireAdmin();
  if ("error" in check) return NextResponse.json({ error: check.error.message }, { status: check.error.status });
  const { adminId } = check;

  const parsed = sendSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.flatten().fieldErrors }, { status: 400 });
  }
  const { subject, html_body, segment_role, preview_only } = parsed.data;

  const db = await import("@/lib/db/admin-content");
  let recipients: { id: string; email: string }[];
  try {
    await db.assertAdminPg(adminId);
    const { campaignRecipientsPg } = await import("@/lib/db/admin-users");
    recipients = await campaignRecipientsPg(segment_role);
  } catch (err) {
    if (err instanceof db.ContentError) return NextResponse.json({ error: err.message }, { status: err.status });
    return NextResponse.json({ error: "Could not load users" }, { status: 500 });
  }

  if (preview_only) {
    return NextResponse.json({ recipientCount: recipients.length });
  }
  if (recipients.length === 0) {
    return NextResponse.json({ error: "No users match this segment." }, { status: 400 });
  }

  let campaignId: string;
  try {
    campaignId = await db.createCampaignPg(adminId, {
      subject,
      html_body,
      segment_role,
      total: recipients.length,
    });
  } catch (err) {
    if (err instanceof db.ContentError) return NextResponse.json({ error: err.message }, { status: err.status });
    return NextResponse.json({ error: "Could not create campaign" }, { status: 500 });
  }

  // Fire-and-track: send sequentially with a small delay so we stay well
  // within Resend's rate limit. Provider errors are counted, never
  // echoed (lib/email.ts returns status only).
  let sent = 0;
  let failed = 0;
  for (const recipient of recipients) {
    const result = await sendEmail({ to: recipient.email, subject, html: html_body });
    if (result.ok) sent++;
    else failed++;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }

  // Counts + admin log in one transaction. The emails are already out,
  // so a bookkeeping failure must not report an error that invites a
  // duplicate resend (the old code ignored these errors too).
  try {
    await db.finishCampaignPg(adminId, campaignId, {
      subject,
      segment_role,
      sent,
      failed,
      total: recipients.length,
    });
  } catch { /* campaign row stays "sending"; counts below are the truth */ }

  return NextResponse.json({ ok: true, sent, failed, total: recipients.length });
}
