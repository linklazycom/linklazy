import { NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";
import { getGuardUser } from "@/lib/auth/guard";
import { getDb } from "@/lib/db/client";
import { savedSearches } from "@/lib/db/schema";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function DELETE(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { user } = await getGuardUser();
  if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
  if (!UUID_RE.test(id)) return NextResponse.json({ ok: true });
  try {
    // Ownership in the WHERE clause: another user's id deletes nothing.
    await getDb().delete(savedSearches).where(and(eq(savedSearches.id, id), eq(savedSearches.userId, user.id)));
  } catch {
    return NextResponse.json({ error: "Could not delete this saved search." }, { status: 500 });
  }
  return NextResponse.json({ ok: true });
}
