import { NextResponse } from "next/server";
import { z } from "zod";
import { requireAdmin } from "@/lib/require-admin";
import { readJson } from "@/lib/links/http";
import { adminRemoveDomain, adminSetDomainStatus } from "@/lib/domains/service";

const UUID = z.string().uuid();
const schema = z.object({ action: z.enum(["disable", "enable", "mark_active"]), note: z.string().max(300).nullish() });

/**
 * Batch E1: AdminBolt PG only. requireAdmin() first, then the service
 * re-checks the admin role in PG profiles and writes the change and its
 * audit log in one transaction. "mark_active" answers 503 while
 * provisioning is off (lib/domains/availability.ts).
 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!UUID.safeParse(id).success) return NextResponse.json({ error: "Domain not found." }, { status: 404 });
  const admin = await requireAdmin();
  if ("error" in admin) return NextResponse.json({ error: admin.error.message }, { status: admin.error.status });
  const parsed = schema.safeParse(await readJson(request, 5_000));
  if (!parsed.success) return NextResponse.json({ error: "Invalid request." }, { status: 400 });

  const res = await adminSetDomainStatus(admin.adminId, id, parsed.data.action, parsed.data.note ?? null);
  if (!res.ok) return NextResponse.json({ error: res.error }, { status: res.status });
  return NextResponse.json({ domain: res.data });
}

export async function DELETE(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!UUID.safeParse(id).success) return NextResponse.json({ error: "Domain not found." }, { status: 404 });
  const admin = await requireAdmin();
  if ("error" in admin) return NextResponse.json({ error: admin.error.message }, { status: admin.error.status });
  const res = await adminRemoveDomain(admin.adminId, id);
  if (!res.ok) return NextResponse.json({ error: res.error }, { status: res.status });
  return NextResponse.json({ ok: true });
}
