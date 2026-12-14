import { NextResponse } from "next/server";
import { readJson } from "@/lib/links/http";
import { loadConnection, webhookSecretMatches } from "@/lib/outreach/saleshandy-server";
import { parseWebhook } from "@/lib/outreach/webhook";
import { applySaleshandyEvent } from "@/lib/outreach/events-server";

/**
 * Receives Saleshandy webhooks (Batch 16B-2). Saleshandy does not sign its calls, so the URL itself carries a long random
 * secret; a wrong one gets the same plain 404 as a page that does not exist. Safe to call twice with the same event.
 */
export async function POST(request: Request, { params }: { params: Promise<{ secret: string }> }) {
  const { secret } = await params;
  let conn;
  try {
    conn = await loadConnection();
  } catch {
    // A database failure is retryable (500), unlike a wrong secret (404).
    return NextResponse.json({ error: "Could not process the event" }, { status: 500 });
  }
  if (!webhookSecretMatches(conn, secret)) return new NextResponse("Not found", { status: 404 });

  const body = await readJson(request, 200_000);
  const parsed = parseWebhook(body);
  // Anything we cannot use (a test ping, an event type we do not handle) is acknowledged, so Saleshandy does not keep retrying it.
  if (!parsed.ok) return NextResponse.json({ ok: true, ignored: parsed.reason });

  try {
    const outcome = await applySaleshandyEvent(parsed.value);
    return NextResponse.json({ ok: true, outcome });
  } catch {
    // Never log the URL secret, the payload, or DB detail.
    console.error("saleshandy webhook failed");
    return NextResponse.json({ error: "Could not process the event" }, { status: 500 });
  }
}
