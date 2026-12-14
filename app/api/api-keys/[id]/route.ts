import { NextResponse } from "next/server";
import { z } from "zod";
import { requireLinkUser } from "@/lib/links/auth";
import { revokeOwnApiKeyPg } from "@/lib/links/db";

const UUID = z.string().uuid();

/** Revokes a key immediately (the row is kept so "last used" history stays visible). */
export async function DELETE(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!UUID.safeParse(id).success) return NextResponse.json({ error: "Key not found." }, { status: 404 });
  const gate = await requireLinkUser();
  if ("error" in gate) return gate.error;

  let revoked: boolean;
  try {
    revoked = await revokeOwnApiKeyPg(id, gate.ctx.userId);
  } catch {
    return NextResponse.json({ error: "Could not revoke the key." }, { status: 500 });
  }
  if (!revoked) return NextResponse.json({ error: "Key not found." }, { status: 404 });
  return NextResponse.json({ ok: true });
}
