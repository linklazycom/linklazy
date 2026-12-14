import { NextResponse } from "next/server";
import { and, eq, inArray } from "drizzle-orm";
import { getGuardUser } from "@/lib/auth/guard";
import { getDb } from "@/lib/db/client";
import { profiles } from "@/lib/db/schema";

export const dynamic = "force-dynamic";

/**
 * Batch F: "Become a seller / Become a buyer" on AdminBolt PG (was a
 * browser Supabase update carrying a client-chosen role). The request
 * body is never read — there is no role, and no user id, for a client to
 * supply. The only transition this route can make is the one the profile
 * page always offered: the session user's own row, buyer or seller ->
 * both. "both" and "admin" are left exactly as they are, so this can
 * neither grant admin nor strip it. The role condition is in the WHERE,
 * not read first, so a role changed concurrently (e.g. by an admin)
 * cannot be overwritten by a stale page.
 */
export async function POST() {
  const { user } = await getGuardUser();
  if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
  if (user.isBanned || user.isSuspended) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  try {
    const db = getDb();
    const [updated] = await db
      .update(profiles)
      .set({ role: "both", updatedAt: new Date() })
      .where(and(eq(profiles.id, user.id), inArray(profiles.role, ["buyer", "seller"])))
      .returning({ role: profiles.role });
    if (updated) return NextResponse.json({ ok: true, role: updated.role });
    // Nothing matched: already "both"/"admin" (a no-op, as before), or
    // the profile row is missing.
    const [current] = await db
      .select({ role: profiles.role })
      .from(profiles)
      .where(eq(profiles.id, user.id))
      .limit(1);
    if (!current) return NextResponse.json({ error: "Profile not found." }, { status: 404 });
    return NextResponse.json({ ok: true, role: current.role });
  } catch {
    return NextResponse.json({ error: "Could not update your role." }, { status: 500 });
  }
}
