import { NextResponse } from "next/server";
import { z } from "zod";
import { getGuardUser } from "@/lib/auth/guard";

/**
 * Notification bell (Batch F: polling only, unconditional PG).
 *
 * The bell polls GET every 30s while visible and PATCHes mark-read;
 * both hit AdminBolt PG, so read notifications cannot resurrect.
 * Identity from getGuardUser; every query is
 * scoped to that user id (dbMarkNotificationsRead ignores other
 * people's ids). Banned/suspended accounts are blocked by the
 * dashboard layout and refused here too, as in chat.
 */

const markReadSchema = z.object({
  ids: z.array(z.string().uuid()).min(1).max(100),
});

async function requireUser() {
  const { user } = await getGuardUser();
  if (!user) return { response: NextResponse.json({ error: "Not authenticated" }, { status: 401 }) };
  if (user.isBanned || user.isSuspended) {
    return { response: NextResponse.json({ error: "Forbidden" }, { status: 403 }) };
  }
  return { user };
}

/** Latest 20 notifications for the signed-in user (the bell's poll). */
export async function GET() {
  const gate = await requireUser();
  if ("response" in gate) return gate.response;
  try {
    const { dbNotifications } = await import("@/lib/db/queries/dashboard");
    const notifications = await dbNotifications(gate.user.id);
    return NextResponse.json({ notifications }, { headers: { "Cache-Control": "no-store" } });
  } catch {
    // The bell keeps its current list on a failed poll and retries in
    // 30s — never answer with an empty list that looks like "all gone".
    return NextResponse.json({ error: "Could not load notifications" }, { status: 500 });
  }
}

/** Mark the given notifications read (own rows only; see dbMarkNotificationsRead). */
export async function PATCH(request: Request) {
  const gate = await requireUser();
  if ("response" in gate) return gate.response;
  const parsed = markReadSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "ids must be 1-100 notification ids" }, { status: 400 });
  }
  try {
    const { dbMarkNotificationsRead } = await import("@/lib/db/queries/dashboard");
    const updated = await dbMarkNotificationsRead(gate.user.id, parsed.data.ids);
    return NextResponse.json({ ok: true, updated });
  } catch {
    return NextResponse.json({ error: "Could not mark notifications read" }, { status: 500 });
  }
}
