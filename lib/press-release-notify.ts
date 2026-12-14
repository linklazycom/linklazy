import { sendEmail } from "@/lib/email";
import { buildPressEmail, type PressStatus } from "@/lib/press-release-flow";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Best-effort status email to the client. Never throws; returns whether
 * it was sent. Batch E4b: the address comes from the better-auth user
 * table in AdminBolt PG (profiles has no email column), lazy-imported
 * so this module stays pg-free at import time.
 */
export async function notifyPressStatus(
  userId: string,
  input: { status: PressStatus; headline: string; note?: string | null; deliveryUrl?: string | null; expectedAt?: string | null }
): Promise<boolean> {
  try {
    if (!UUID_RE.test(userId)) return false;
    const [{ eq }, { getDb }, { authUser }] = await Promise.all([
      import("drizzle-orm"),
      import("@/lib/db/client"),
      import("@/lib/auth/schema"),
    ]);
    const [row] = await getDb().select({ email: authUser.email }).from(authUser).where(eq(authUser.id, userId)).limit(1);
    if (!row?.email) return false;
    const mail = buildPressEmail({ ...input, siteUrl: process.env.NEXT_PUBLIC_SITE_URL ?? "https://linklazy.com" });
    const result = await sendEmail({ to: row.email, subject: mail.subject, html: mail.html });
    return result.ok;
  } catch {
    return false;
  }
}
