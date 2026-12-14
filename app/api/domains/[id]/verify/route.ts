import { NextResponse } from "next/server";
import { z } from "zod";
import { requireLinkUser } from "@/lib/links/auth";
import { verifyDomainNow } from "@/lib/domains/service";

const UUID = z.string().uuid();

export async function POST(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!UUID.safeParse(id).success) return NextResponse.json({ error: "Domain not found." }, { status: 404 });
  const gate = await requireLinkUser();
  if ("error" in gate) return gate.error;

  // Batch E1: provisioning is off, so this answers 503 and runs no DNS
  // or hosting-API call (lib/domains/availability.ts). The old rate limit
  // guarded those calls and goes with them.
  const res = await verifyDomainNow(gate.ctx.userId, id);
  if (!res.ok) return NextResponse.json({ error: res.error }, { status: res.status });
  return NextResponse.json({ domain: res.data });
}
