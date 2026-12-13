import { NextResponse } from "next/server";
import { z } from "zod";
import { getGuardUser } from "@/lib/auth/guard";
import { isDbReadsEnabled } from "@/lib/db/flag";

/**
 * Notification bell in PG mode (migration Batch 9C).
 *
 * AdminBolt PG has no Supabase realtime, so the bell polls this route
 * every 30s instead of subscribing to postgres_changes. Both verbs are
 * gated on DB_READS — the same flag that moved the bell's reads to PG
 * (Batch 6) — because the mark-read write must land in the database
 * the poll reads from, or read notifications would resurrect on the
 * next poll. DB_WRITES stays money-only (Batch 8).
 *
 * Flag off: 404. The bell never calls here then; it keeps its Supabase
 * load + realtime + mark-read exactly as before. PG code is
 * lazy-imported inside the flag-on branch so pg never loads otherwise.
 * Identity comes from getGuardUser (Supabase session, or better-auth
 * when AUTH_PG is on); every query is scoped to that user id.
 */

const markReadSchema = z.object({
  ids: z.array(z.string().uuid()).min(1).max(100),
});

function pgModeOff() {
  return NextResponse.json(
    { error: "Notifications polling is only available in PG mode (DB_READS=on)" },
    { status: 404 }
  );
}

/** Latest 20 notifications for the signed-in user (the bell's poll). */
export async function GET() {
  if (!isDbReadsEnabled()) return pgModeOff();
  const { user } = await getGuardUser();
  if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });

  try {
    const { dbNotifications } = await import("@/lib/db/queries/dashboard");
    const notifications = await dbNotifications(user.id);
    return NextResponse.json(
      { notifications },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch {
    // The bell keeps its current list on a failed poll and retries in
    // 30s — never answer with an empty list that looks like "all gone".
    return NextResponse.json({ error: "Could not load notifications" }, { status: 500 });
  }
}

/** Mark the given notifications read (own rows only; see dbMarkNotificationsRead). */
export async function PATCH(request: Request) {
  if (!isDbReadsEnabled()) return pgModeOff();
  const { user } = await getGuardUser();
  if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });

  const parsed = markReadSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "ids must be 1-100 notification ids" }, { status: 400 });
  }

  try {
    const { dbMarkNotificationsRead } = await import("@/lib/db/queries/dashboard");
    const updated = await dbMarkNotificationsRead(user.id, parsed.data.ids);
    return NextResponse.json({ ok: true, updated });
  } catch {
    return NextResponse.json({ error: "Could not mark notifications read" }, { status: 500 });
  }
}
