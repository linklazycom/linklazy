import { eq } from "drizzle-orm";
import { getDb } from "./client";
import { MoneyError, type Tx } from "./money/wallet";
import { profiles, supportTicketMessages, supportTickets } from "./schema";

export { MoneyError };

/**
 * Shared admin gate + support reply for Batch D part 3 (admin money /
 * users / orders / support on AdminBolt PostgreSQL). Server-only: it
 * imports pg, so routes reach it through a lazy dynamic import()
 * behind the DB flag check, like the Batch C money modules.
 *
 * requireAdmin() (lib/require-admin.ts) runs first in every route and
 * takes the identity from the session, but it only refuses a banned
 * admin in PG-auth mode and never a suspended one. The checks here
 * close that gap against the PG profiles row itself: role must still
 * be "admin" and the account must be neither banned nor suspended.
 * For writes this module owns, the check runs inside the write
 * transaction under a row lock; for the Batch C money helpers
 * (lib/db/money/*), which already re-check the role inside their own
 * transaction via requireAdminTx, routes call assertActiveAdminPg()
 * first so a banned/suspended admin is refused before any money moves.
 */

/**
 * Re-check the acting admin inside a write transaction. FOR SHARE
 * blocks a concurrent role/ban/suspend update of this profile until
 * the transaction ends, so the privilege checked here is the
 * privilege the writes commit under.
 */
export async function requireActiveAdminTx(tx: Tx, adminId: string): Promise<void> {
  const rows = await tx
    .select({ role: profiles.role, isBanned: profiles.isBanned, isSuspended: profiles.isSuspended })
    .from(profiles)
    .where(eq(profiles.id, adminId))
    .for("share");
  const admin = rows[0];
  if (!admin || admin.role !== "admin" || admin.isBanned || admin.isSuspended) {
    throw new MoneyError("Forbidden", 403, "forbidden");
  }
}

/** Standalone active-admin check for admin reads and Batch C helpers. */
export async function assertActiveAdminPg(adminId: string): Promise<void> {
  await getDb().transaction((tx) => requireActiveAdminTx(tx, adminId));
}

export interface AdminSupportReplyResult {
  email: string;
  subject: string;
  userId: string | null;
  /** Guest ticket link material for the customer's email only — the
   * route must never put this in its response. */
  accessToken: string;
}

/**
 * Admin support reply: ticket row locked FOR UPDATE, message insert
 * and status change in one transaction, so two admins replying at
 * once cannot interleave a message with the other reply's status,
 * and a failed status update cannot leave an orphan message.
 * The original route wrote no admin_logs row here, so none is added.
 */
export async function adminSupportReplyPg(input: {
  adminId: string;
  ticketId: string;
  message: string;
  close?: boolean;
}): Promise<AdminSupportReplyResult> {
  return getDb().transaction(async (tx) => {
    await requireActiveAdminTx(tx, input.adminId);
    const rows = await tx
      .select({
        id: supportTickets.id,
        email: supportTickets.email,
        subject: supportTickets.subject,
        userId: supportTickets.userId,
        accessToken: supportTickets.accessToken,
      })
      .from(supportTickets)
      .where(eq(supportTickets.id, input.ticketId))
      .for("update");
    const ticket = rows[0];
    if (!ticket) throw new MoneyError("Ticket not found", 404, "not_found");

    await tx.insert(supportTicketMessages).values({
      ticketId: ticket.id,
      senderType: "admin",
      senderName: "LinkLazy Support",
      body: input.message,
    });
    await tx
      .update(supportTickets)
      .set({ status: input.close ? "closed" : "replied", updatedAt: new Date() })
      .where(eq(supportTickets.id, ticket.id));

    return {
      email: ticket.email,
      subject: ticket.subject,
      userId: ticket.userId,
      accessToken: ticket.accessToken,
    };
  });
}
