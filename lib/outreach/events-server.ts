import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { getDb } from "@/lib/db/client";
import { outreachCampaigns, outreachContacts, outreachEvents, outreachSends, outreachSuppressions } from "@/lib/db/schema";
import type { Tx } from "@/lib/db/money/wallet";
import { canMoveSendStatus, eventEffect, type ParsedWebhook } from "@/lib/outreach/webhook";
import { classifyReply, type TicketKind } from "@/lib/outreach/reply";
import { notifyAdminOfReply } from "@/lib/outreach/notify-server";

/**
 * Applies one Saleshandy webhook event (Batch 16B-2; AdminBolt PG in
 * Batch E3): records it once (a repeat delivery is ignored), moves the
 * send forward, and puts bounces and unsubscribes on the do-not-email
 * list (the database trigger then stops the contact being mailed again).
 * A reply also opens (or adds to) the contact's ticket (16B-3).
 *
 * Everything runs in ONE transaction, which replaces the old
 * delete-the-event-on-ticket-failure dance: if any part fails, the event
 * record rolls back with it, so Saleshandy's retry is treated as new,
 * not as a duplicate (otherwise the reply would be lost). Replay safety
 * is the dedupe_key unique constraint (insert ... on conflict do
 * nothing), so two concurrent deliveries of the same event serialise on
 * it and only one applies the effects. The caller has already checked
 * the webhook URL secret in constant time; nothing here logs the secret,
 * the provider key, or the raw payload.
 */
export type EventOutcome = "recorded" | "duplicate" | "unknown_contact";

/**
 * outreach_record_reply (SQL 052) ported verbatim: the same
 * event again changes nothing; an automatic answer never downgrades a
 * real reply; a real reply reopens a closed ticket; the preview and
 * last-reply time only move forward. Runs in the caller's transaction.
 */
async function recordReplyTx(
  tx: Tx,
  p: {
    contactId: string; campaignId: string | null; sendId: string | null; email: string;
    subject: string | null; conversation: string | null; text: string | null;
    kind: TicketKind; eventId: string; at: string | null;
  }
): Promise<string> {
  if (!["reply", "auto_reply", "no_thanks"].includes(p.kind)) throw new Error("Could not record the reply ticket");
  try {
    const existing = await tx.execute(sql`
      select m.ticket_id from public.outreach_ticket_messages m where m.event_id = ${p.eventId}::uuid`);
    if (existing.rows[0]) return (existing.rows[0] as { ticket_id: string }).ticket_id;

    const upserted = await tx.execute(sql`
      with v as (
        select coalesce(${p.at}::timestamptz, now()) as at_time,
               nullif(left(btrim(regexp_replace(coalesce(${p.text}::text, ''), '\s+', ' ', 'g')), 200), '') as preview
      )
      insert into public.outreach_tickets as t
        (contact_id, campaign_id, send_id, email, subject, conversation_id, kind, reply_count, last_reply_at, last_reply_preview)
      select ${p.contactId}::uuid, ${p.campaignId}::uuid, ${p.sendId}::uuid, left(${p.email}::text, 254),
             left(${p.subject}::text, 200), left(${p.conversation}::text, 60), ${p.kind}::text, 1, v.at_time, v.preview
      from v
      on conflict (contact_id) do update set
        reply_count        = t.reply_count + 1,
        conversation_id    = coalesce(excluded.conversation_id, t.conversation_id),
        subject            = coalesce(excluded.subject, t.subject),
        kind               = case when excluded.kind = 'auto_reply' then t.kind else excluded.kind end,
        status             = case when t.status = 'closed' and excluded.kind <> 'auto_reply' then 'new' else t.status end,
        closed_at          = case when t.status = 'closed' and excluded.kind <> 'auto_reply' then null else t.closed_at end,
        last_reply_preview = case when excluded.last_reply_at >= coalesce(t.last_reply_at, '-infinity'::timestamptz) then excluded.last_reply_preview else t.last_reply_preview end,
        last_reply_at      = greatest(coalesce(t.last_reply_at, excluded.last_reply_at), excluded.last_reply_at),
        updated_at         = now()
      returning t.id`);
    const ticketId = (upserted.rows[0] as { id: string }).id;

    await tx.execute(sql`
      insert into public.outreach_ticket_messages (ticket_id, kind, body, event_id, created_at)
      values (${ticketId}::uuid, 'reply', left(coalesce(${p.text}::text, ''), 5000), ${p.eventId}::uuid,
              coalesce(${p.at}::timestamptz, now()))`);
    return ticketId;
  } catch {
    // Sanitized: the transaction rolls back, the webhook route answers 500
    // and Saleshandy retries. No payload or DB detail escapes.
    throw new Error("Could not record the reply ticket");
  }
}

export async function applySaleshandyEvent(p: ParsedWebhook): Promise<EventOutcome> {
  const result = await getDb().transaction(async (tx) => {
    // Locking the contact serialises concurrent events for one person, so
    // a send status can never move backwards on a stale read.
    const [contact] = await tx.select({ id: outreachContacts.id }).from(outreachContacts)
      .where(eq(outreachContacts.email, p.email)).limit(1).for("update");
    if (!contact) return { outcome: "unknown_contact" as EventOutcome, notify: null };

    // Pick the send this event belongs to: the one in the same Saleshandy sequence if we can tell, else the latest.
    const sends = await tx.select({ id: outreachSends.id, status: outreachSends.status, campaignId: outreachSends.campaignId })
      .from(outreachSends).where(eq(outreachSends.contactId, contact.id))
      .orderBy(desc(outreachSends.createdAt)).limit(10);
    let send = sends[0] ?? null;
    if (p.sequenceId && sends.length > 1) {
      const camps = await tx.select({ id: outreachCampaigns.id }).from(outreachCampaigns)
        .where(and(inArray(outreachCampaigns.id, sends.map((s) => s.campaignId)), eq(outreachCampaigns.sequenceId, p.sequenceId)));
      const match = new Set(camps.map((c) => c.id));
      send = sends.find((s) => match.has(s.campaignId)) ?? send;
    }

    const inserted = await tx.insert(outreachEvents).values({
      dedupeKey: p.dedupeKey, event: p.event, email: p.email, contactId: contact.id,
      sendId: send?.id ?? null, sequenceId: p.sequenceId,
      occurredAt: p.occurredAt ? new Date(p.occurredAt) : null, detail: p.detail,
    }).onConflictDoNothing().returning({ id: outreachEvents.id });
    if (inserted.length === 0) return { outcome: "duplicate" as EventOutcome, notify: null };

    let notify: { email: string; subject: string | null; preview: string | null; kind: TicketKind; ticketId: string } | null = null;
    if (p.event === "reply-received") {
      const text = typeof p.detail.reply === "string" ? p.detail.reply : null;
      const subject = typeof p.detail.subject === "string" ? p.detail.subject : null;
      const kind = classifyReply(text);
      const ticketId = await recordReplyTx(tx, {
        contactId: contact.id,
        campaignId: send?.campaignId ?? null,
        sendId: send?.id ?? null,
        email: p.email,
        subject,
        conversation: typeof p.detail.conversation_id === "string" ? p.detail.conversation_id : null,
        text,
        kind,
        eventId: inserted[0].id,
        at: p.occurredAt,
      });
      notify = { email: p.email, subject, preview: text, kind, ticketId };
    }

    const effect = eventEffect(p.event);
    if (send) {
      const set: Partial<typeof outreachSends.$inferInsert> = {
        lastEvent: p.event,
        lastEventAt: p.occurredAt ? new Date(p.occurredAt) : new Date(),
      };
      if (effect.sendStatus && canMoveSendStatus(send.status, effect.sendStatus)) set.status = effect.sendStatus;
      await tx.update(outreachSends).set(set).where(eq(outreachSends.id, send.id));
    }
    if (effect.suppression) {
      await tx.insert(outreachSuppressions)
        .values({ email: p.email, reason: effect.suppression, note: "from Saleshandy" })
        .onConflictDoNothing();
    }
    return { outcome: "recorded" as EventOutcome, notify };
  });

  // Tell the admin only after the transaction committed (best effort:
  // this never fails or delays recording the reply).
  if (result.notify) await notifyAdminOfReply(result.notify);
  return result.outcome;
}
