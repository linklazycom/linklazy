import { and, asc, eq, gte } from "drizzle-orm";
import { getDb } from "./client";
import { inquiries, inquiryMessages, messages, orders } from "./schema";
import type { ChatMessage } from "@/lib/chat/messages";

/**
 * Batch F chat reads (the polling half; sends stay in lib/db/orders.ts
 * and the inquiry messages route, Batch C). Parties only — a non-party
 * and a missing order/inquiry both return null, so the route answers
 * the same 404 and existence is never confirmed. Admins are NOT parties
 * here (admin order views have their own routes); this is the buyer/
 * seller chat exactly as the old RLS-scoped realtime read was.
 * Allowlisted columns only: original_body (unfiltered contact info)
 * never leaves the server, and no sender name/avatar is joined.
 *
 * `since` is inclusive (gte): the client dedupes by id, so messages
 * sharing the cursor timestamp cannot be skipped. The cap pages
 * forward naturally — a longer history arrives over successive polls.
 */
export const CHAT_PAGE_LIMIT = 1000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (v: string) => UUID_RE.test(v);

type Row = { id: string; sender_id: string; body: string; was_filtered: boolean; created_at: Date };
const shape = (rows: Row[]): ChatMessage[] =>
  rows.map((r) => ({ ...r, created_at: r.created_at.toISOString() }));

export async function listOrderMessagesPg(
  orderId: string, userId: string, since: Date | null
): Promise<ChatMessage[] | null> {
  if (!isUuid(orderId)) return null;
  const db = getDb();
  const [order] = await db.select({ buyerId: orders.buyerId, sellerId: orders.sellerId })
    .from(orders).where(eq(orders.id, orderId)).limit(1);
  if (!order || (order.buyerId !== userId && order.sellerId !== userId)) return null;
  const rows = await db.select({
      id: messages.id, sender_id: messages.senderId, body: messages.body,
      was_filtered: messages.wasFiltered, created_at: messages.createdAt,
    }).from(messages)
    .where(since
      ? and(eq(messages.orderId, orderId), gte(messages.createdAt, since))
      : eq(messages.orderId, orderId))
    .orderBy(asc(messages.createdAt), asc(messages.id))
    .limit(CHAT_PAGE_LIMIT);
  return shape(rows);
}

export async function listInquiryMessagesPg(
  inquiryId: string, userId: string, since: Date | null
): Promise<ChatMessage[] | null> {
  if (!isUuid(inquiryId)) return null;
  const db = getDb();
  const [inquiry] = await db.select({ buyerId: inquiries.buyerId, sellerId: inquiries.sellerId })
    .from(inquiries).where(eq(inquiries.id, inquiryId)).limit(1);
  if (!inquiry || (inquiry.buyerId !== userId && inquiry.sellerId !== userId)) return null;
  const rows = await db.select({
      id: inquiryMessages.id, sender_id: inquiryMessages.senderId, body: inquiryMessages.body,
      was_filtered: inquiryMessages.wasFiltered, created_at: inquiryMessages.createdAt,
    }).from(inquiryMessages)
    .where(since
      ? and(eq(inquiryMessages.inquiryId, inquiryId), gte(inquiryMessages.createdAt, since))
      : eq(inquiryMessages.inquiryId, inquiryId))
    .orderBy(asc(inquiryMessages.createdAt), asc(inquiryMessages.id))
    .limit(CHAT_PAGE_LIMIT);
  return shape(rows);
}
