import { NextResponse } from "next/server";
import { filterContactInfo } from "@/lib/chat-filter";
import { orderErrorResponse, requireOrderUser } from "@/lib/api/order-guard";
import { z } from "zod";

const messageSchema = z.object({
  body: z.string().trim().min(1).max(2000),
});

/**
 * Batch F chat poll: history / messages since an inclusive cursor.
 * Identity from getGuardUser; banned/suspended get 403 (same as the
 * send gate and the dashboard layout); non-parties and missing orders
 * get the same 404. No DB_WRITES gate — this is a read.
 */
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { getGuardUser } = await import("@/lib/auth/guard");
  const { user } = await getGuardUser();
  if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
  if (user.isBanned || user.isSuspended) return NextResponse.json({ error: "Your account cannot do this." }, { status: 403 });
  try {
    const { listOrderMessagesPg } = await import("@/lib/db/chat");
    const { parsePollCursor } = await import("@/lib/chat/messages");
    const since = parsePollCursor(new URL(request.url).searchParams.get("since"));
    const messages = await listOrderMessagesPg(id, user.id, since);
    if (!messages) return NextResponse.json({ error: "Not found" }, { status: 404 });
    return NextResponse.json({ messages }, { headers: { "Cache-Control": "no-store" } });
  } catch {
    return NextResponse.json({ error: "Could not load messages." }, { status: 500 });
  }
}

/** Order chat send (Batch C): parties only, contact info filtered. */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const gate = await requireOrderUser();
  if ("response" in gate) return gate.response;

  const body = await request.json().catch(() => null);
  const parsed = messageSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.flatten().fieldErrors }, { status: 400 });
  }

  const { filtered, wasFiltered } = filterContactInfo(parsed.data.body);

  try {
    const { postOrderMessagePg } = await import("@/lib/db/orders");
    const message = await postOrderMessagePg({
      orderId: id,
      userId: gate.user.id,
      body: filtered,
      wasFiltered,
      originalBody: wasFiltered ? parsed.data.body : null,
    });
    return NextResponse.json({ ok: true, wasFiltered, message });
  } catch (err) {
    return orderErrorResponse(err, "Could not send this message. Please try again.");
  }
}
