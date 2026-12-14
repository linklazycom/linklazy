import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/require-admin";
import { readJson } from "@/lib/links/http";
import { validateFieldMap } from "@/lib/outreach/saleshandy";
import { disconnectConnection, rotateWebhookSecret, saveApiKey, saveFieldMap, testSaleshandy } from "@/lib/outreach/saleshandy-server";
import { OutreachError } from "@/lib/outreach/db-server";

/** Saleshandy connection settings (admin only). The API key is encrypted before it is stored and is never sent back to the browser. */
export async function POST(request: Request) {
  const auth = await requireAdmin();
  if ("error" in auth) return NextResponse.json({ error: auth.error.message }, { status: auth.error.status });
  const body = await readJson(request, 10_000);
  if (!body || typeof body !== "object") return NextResponse.json({ error: "Invalid request." }, { status: 400 });
  const b = body as Record<string, unknown>;

  try {
    switch (b.action) {
      case "save_key": {
        const key = typeof b.api_key === "string" ? b.api_key.trim() : "";
        if (key.length < 16 || key.length > 300 || /\s/.test(key)) return NextResponse.json({ error: "That does not look like a Saleshandy API key. Copy it again from Saleshandy > Settings > API Key.", field: "api_key" }, { status: 400 });
        await saveApiKey(auth.adminId, key);
        return NextResponse.json({ ok: true });
      }
      case "save_fields": {
        const v = validateFieldMap(b.field_map);
        if (!v.ok) return NextResponse.json({ error: v.message, field: v.field }, { status: 400 });
        await saveFieldMap(auth.adminId, v.value);
        return NextResponse.json({ ok: true });
      }
      case "test": {
        const result = await testSaleshandy(auth.adminId);
        return NextResponse.json(result);
      }
      case "rotate_webhook": {
        await rotateWebhookSecret(auth.adminId);
        return NextResponse.json({ ok: true });
      }
      case "disconnect": {
        await disconnectConnection(auth.adminId);
        return NextResponse.json({ ok: true });
      }
      default:
        return NextResponse.json({ error: "Unknown action." }, { status: 400 });
    }
  } catch (err) {
    if (err instanceof OutreachError) return NextResponse.json({ error: err.message }, { status: err.status });
    // Only the connection helpers' own fixed messages reach here; DB and
    // provider detail (and never the key) stays server-side.
    const known = err instanceof Error && /^(PROVIDER_KEY_ENCRYPTION_SECRET is not set|Could not create the connection)/.test(err.message);
    return NextResponse.json({ error: known ? (err as Error).message.slice(0, 200) : "Something went wrong." }, { status: 500 });
  }
}
