/**
 * Thin wrapper around Resend for transactional email (saved-search alerts,
 * future order/dispute notifications). Requires RESEND_API_KEY and
 * EMAIL_FROM env vars on the server. If unset, sendEmail no-ops with a console
 * warning instead of throwing — so the rest of the app keeps working even
 * before email is configured.
 */
export async function sendEmail(params: {
  to: string;
  subject: string;
  html: string;
}): Promise<{ ok: boolean; error?: string }> {
  const apiKey = process.env.RESEND_API_KEY;
  const from = process.env.EMAIL_FROM;

  if (!apiKey || !from) {
    console.warn("sendEmail skipped — RESEND_API_KEY or EMAIL_FROM not configured");
    return { ok: false, error: "Email not configured" };
  }

  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from,
        to: params.to,
        subject: params.subject,
        html: params.html,
      }),
    });

    if (!res.ok) {
      // Status only: provider bodies can echo addresses/keys into logs.
      // Logged here, centrally: several callers (support notices, link
      // checks) are fire-and-forget, so without this a broken sender
      // failed in complete silence.
      console.error(`sendEmail failed: Resend error ${res.status}`);
      return { ok: false, error: `Resend error ${res.status}` };
    }
    return { ok: true };
  } catch {
    console.error("sendEmail failed: email request failed");
    return { ok: false, error: "Email request failed" };
  }
}
