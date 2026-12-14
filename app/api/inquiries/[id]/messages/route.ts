import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { getGuardUser } from "@/lib/auth/guard";
import { filterContactInfo } from "@/lib/chat-filter";
import { getDb } from "@/lib/db/client";
import { inquiries, inquiryMessages, siteSettings } from "@/lib/db/schema";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const messageSchema = z.object({ body: z.string().trim().min(1).max(2000) });

/** Batch C: PG; participants only, platform chat switch and contact filter kept. */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { user } = await getGuardUser();
  if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
  if (user.isBanned || user.isSuspended) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  if (!UUID_RE.test(id)) return NextResponse.json({ error: "Not found" }, { status: 404 });
  const db = getDb();
  try {
    const [chatSetting] = await db.select({ value: siteSettings.value }).from(siteSettings)
      .where(eq(siteSettings.key, "order_chat_enabled")).limit(1);
    if (chatSetting?.value === "off") {
      return NextResponse.json({ error: "Messaging is temporarily paused platform-wide. Please try again later." }, { status: 403 });
    }
    const [inquiry] = await db.select({ buyerId: inquiries.buyerId, sellerId: inquiries.sellerId })
      .from(inquiries).where(eq(inquiries.id, id)).limit(1);
    if (!inquiry || (inquiry.buyerId !== user.id && inquiry.sellerId !== user.id)) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }
    const parsed = messageSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return NextResponse.json({ error: parsed.error.flatten().fieldErrors }, { status: 400 });
    const { filtered, wasFiltered } = filterContactInfo(parsed.data.body);
    const inserted = await db.transaction(async (tx) => {
      const [row] = await tx.insert(inquiryMessages).values({
        inquiryId: id, senderId: user.id, body: filtered, wasFiltered,
        originalBody: wasFiltered ? parsed.data.body : null,
      }).returning({
        id: inquiryMessages.id, sender_id: inquiryMessages.senderId, body: inquiryMessages.body,
        was_filtered: inquiryMessages.wasFiltered, created_at: inquiryMessages.createdAt,
      });
      await tx.update(inquiries).set({ updatedAt: new Date() }).where(eq(inquiries.id, id));
      return row;
    });
    return NextResponse.json({ ok: true, wasFiltered, message: { ...inserted, created_at: inserted.created_at.toISOString() } });
  } catch {
    return NextResponse.json({ error: "Could not send your message." }, { status: 500 });
  }
}

/**
 * Batch F chat poll: history / messages since an inclusive cursor.
 * Banned/suspended 403 (same as send); non-parties and missing
 * inquiries get the same 404.
 */
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { user } = await getGuardUser();
  if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
  if (user.isBanned || user.isSuspended) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  try {
    const { listInquiryMessagesPg } = await import("@/lib/db/chat");
    const { parsePollCursor } = await import("@/lib/chat/messages");
    const since = parsePollCursor(new URL(request.url).searchParams.get("since"));
    const messages = await listInquiryMessagesPg(id, user.id, since);
    if (!messages) return NextResponse.json({ error: "Not found" }, { status: 404 });
    return NextResponse.json({ messages }, { headers: { "Cache-Control": "no-store" } });
  } catch {
    return NextResponse.json({ error: "Could not load messages." }, { status: 500 });
  }
}
