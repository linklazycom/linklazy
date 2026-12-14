import { NextResponse } from "next/server";
import { checkRateLimit, getRequestIp } from "@/lib/rate-limit";
import { getUnsubscribeSecret, parseUnsubscribeToken, verifyUnsubscribeToken } from "@/lib/outreach/token";
import { addUnsubscribeSuppressionPg, contactEmailByIdPg } from "@/lib/outreach/db-server";

/**
 * Public unsubscribe (Batch 16B-1). Works for the confirm button on /unsubscribe/<token> and for the one-click
 * POST that mail apps send for the List-Unsubscribe header (token in the query string, RFC 8058).
 * Safe to repeat. A GET never unsubscribes anyone: mail scanners open links, only a POST counts.
 */
export async function POST(request: Request) {
  const ip = getRequestIp(request);
  const { allowed } = await checkRateLimit("outreach_unsubscribe", ip, { max: 30, windowMinutes: 60 });
  if (!allowed) return NextResponse.json({ error: "Too many requests. Please try again later." }, { status: 429 });

  let token: unknown = new URL(request.url).searchParams.get("t");
  if (!token) {
    try {
      const text = await request.text();
      if (text.length < 2000) token = (JSON.parse(text) as { token?: unknown }).token;
    } catch {
      /* not JSON (e.g. the form-encoded one-click body): the token was in the query string */
    }
  }

  const secret = getUnsubscribeSecret();
  const parsed = parseUnsubscribeToken(token);
  if (!secret || !parsed) return NextResponse.json({ error: "This link is not valid." }, { status: 400 });

  let email: string | null;
  try {
    email = await contactEmailByIdPg(parsed.id);
  } catch {
    return NextResponse.json({ error: "Something went wrong. Please try again." }, { status: 500 });
  }
  // Same answer for "no such contact" and "bad signature", and the
  // constant-time check runs either way: nothing is revealed about who
  // is on the list, by the response or by its timing.
  const valid = verifyUnsubscribeToken(secret, parsed, email ?? "unknown@invalid.example");
  if (!email || !valid) return NextResponse.json({ error: "This link is not valid." }, { status: 400 });

  try {
    await addUnsubscribeSuppressionPg(email);
  } catch {
    return NextResponse.json({ error: "Something went wrong. Please try again." }, { status: 500 });
  }
  return NextResponse.json({ ok: true });
}
