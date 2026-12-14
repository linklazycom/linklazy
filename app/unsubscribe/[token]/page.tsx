import { UnsubscribeForm } from "@/components/outreach/unsubscribe-form";
import { maskEmail } from "@/lib/outreach/email";
import { getUnsubscribeSecret, parseUnsubscribeToken, verifyUnsubscribeToken } from "@/lib/outreach/token";
import { contactEmailByIdPg } from "@/lib/outreach/db-server";

export const metadata = { title: "Unsubscribe", robots: { index: false, follow: false } };
export const dynamic = "force-dynamic";

/** Opening this page never unsubscribes anyone (mail scanners open links); the person must press the button. */
export default async function UnsubscribePage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const secret = getUnsubscribeSecret();
  const parsed = parseUnsubscribeToken(token);
  let email: string | null = null;
  if (secret && parsed) {
    const found = await contactEmailByIdPg(parsed.id).catch(() => null);
    // The constant-time check runs whether or not the contact exists, and
    // a bad signature renders exactly like an unknown contact.
    const valid = verifyUnsubscribeToken(secret, parsed, found ?? "unknown@invalid.example");
    if (found && valid) email = found;
  }

  return (
    <main className="mx-auto max-w-md space-y-4 px-4 py-16">
      <h1 className="font-display text-2xl font-medium">Unsubscribe</h1>
      {email ? <UnsubscribeForm token={token} email={maskEmail(email)} /> : <p className="text-sm text-muted">This unsubscribe link is not valid or has expired. If you keep receiving emails you do not want, reply to the message and tell us.</p>}
    </main>
  );
}
