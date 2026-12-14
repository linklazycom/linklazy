import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/require-admin";
import { testProvider } from "@/lib/api-providers";

/**
 * Admin "Test connection" (Batch E4a: PostgreSQL). The PG admin role is
 * re-checked before the one tiny outbound call; the result message is
 * key-redacted in lib/api-providers.ts and a database failure here is a
 * plain sanitised failure, never raw error text.
 */
export async function POST(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireAdmin();
  if ("error" in auth) return NextResponse.json({ error: auth.error.message }, { status: auth.error.status });
  const { id } = await params;
  const db = await import("@/lib/db/usage-content");
  try {
    await db.assertUsageAdminPg(auth.adminId);
  } catch (err) {
    if (err instanceof db.UsageContentError) return NextResponse.json({ error: err.message }, { status: err.status });
    return NextResponse.json({ ok: false, ms: 0, message: "Could not test the provider." }, { status: 500 });
  }
  try {
    return NextResponse.json(await testProvider(id));
  } catch {
    return NextResponse.json({ ok: false, ms: 0, message: "Could not test the provider." }, { status: 500 });
  }
}
