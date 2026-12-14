import { NextResponse } from "next/server";
import { z } from "zod";
import { requireAdmin } from "@/lib/require-admin";
import { adminSetBioDisabled } from "@/lib/bio/service";
import { readJson } from "@/lib/links/http";
import { cleanText } from "@/lib/links/fields";

const schema = z.object({ action: z.enum(["takedown", "restore"]), note: z.string().max(500).nullish(), flag_owner: z.boolean().optional() });

/**
 * Admin takedown / restore of a bio page. Batch E1: AdminBolt PG only —
 * requireAdmin() first, then the service re-checks the admin role in PG
 * profiles and writes the change, the optional owner flag and the audit
 * log in one transaction. Errors are the service's sanitized messages.
 */
export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!z.string().uuid().safeParse(id).success) return NextResponse.json({ error: "Page not found." }, { status: 404 });
  const admin = await requireAdmin();
  if ("error" in admin) return NextResponse.json({ error: admin.error.message }, { status: admin.error.status });

  const parsed = schema.safeParse(await readJson(request, 10_000));
  if (!parsed.success) return NextResponse.json({ error: "Invalid request." }, { status: 400 });

  const res = await adminSetBioDisabled(admin.adminId, id, {
    action: parsed.data.action,
    note: cleanText(parsed.data.note, 500),
    flagOwner: !!parsed.data.flag_owner,
  });
  if (!res.ok) return NextResponse.json({ error: res.error }, { status: res.status });
  return NextResponse.json({ ok: true });
}
