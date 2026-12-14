import { and, asc, desc, eq, gt, inArray, isNull, ne, or } from "drizzle-orm";
import { getDb } from "../client";
import {
  creditsLedger,
  exchangeMatches,
  inquiries,
  messages,
  notifications,
  orders,
  sites,
  siteUnlocks,
  supportTicketMessages,
  supportTickets,
} from "../schema";
import { maskDomain } from "./public";
import { isUuid } from "./site-detail";
import { domainForViewer } from "@/lib/match-flow";

/**
 * Dashboard page reads on AdminBolt PostgreSQL (Batch B part 3):
 * inquiries, exchange matches, order messages and support tickets.
 *
 * There is no RLS in front of these queries, so the rules the Supabase
 * policies / `sites_public` view enforced are explicit in every query:
 *
 *   - Inquiries and order messages: only a party to the row
 *     (buyer_id / seller_id = viewer). No admin exception — the pages
 *     never had one; admins use the admin panel.
 *   - Inquiry domains follow the old `sites_public` view exactly: the
 *     row is visible only when approved (or the viewer's own / a
 *     non-banned admin's), and the real domain only for the owner, a
 *     non-banned admin, an active PPV wallet unlock (unexpired, not
 *     reversed), a legacy quota unlock (credits_ledger 'unlock_spend'),
 *     or a party to an order for that site. A buyer who has only sent
 *     an inquiry sees the masked domain.
 *   - Order-message domains are real, as before: the viewer is a party
 *     to that order, which is exactly the order-party rule above.
 *   - Matches: only proposals involving a site the viewer owns, and
 *     the other party's domain stays masked until accepted
 *     (domainForViewer, unchanged).
 *   - Support: only the viewer's own tickets (user_id = viewer);
 *     guest tickets (user_id null) are not reachable here, and the
 *     access token / email columns are never selected.
 *
 * Seller names and avatars are never selected at all — none of these
 * pages display them ("Verified Seller" elsewhere). Every result is
 * built field by field from an explicit allowlist, never spread from a
 * row. Field names stay snake_case to match the rows the pages already
 * consumed. Malformed ids return null / empty instead of reaching a
 * uuid column as a query error, so callers answer 404 without revealing
 * whether a row exists.
 */

/** The slice of getGuardUser() this module needs. */
export interface DashboardViewer {
  id: string;
  role: string;
  isBanned: boolean;
}

function validViewer(viewer: DashboardViewer): boolean {
  return isUuid(viewer.id);
}

/**
 * `sites_public` domain/niche for a set of sites and one viewer.
 * Sites the viewer may not see at all (non-approved and not theirs)
 * are simply absent from the map, like the view returning no row.
 */
async function publicSiteLabels(
  siteIds: string[],
  viewer: DashboardViewer
): Promise<Map<string, { domain: string; niche: string }>> {
  const labels = new Map<string, { domain: string; niche: string }>();
  if (!siteIds.length) return labels;
  const db = getDb();
  // A banned admin gets no admin sight (matching site-detail.ts).
  const isAdmin = viewer.role === "admin" && !viewer.isBanned;

  const [siteRows, walletUnlockRows, quotaUnlockRows, orderRows] = await Promise.all([
    db
      .select({
        id: sites.id,
        ownerId: sites.ownerId,
        domain: sites.domain,
        niche: sites.niche,
        status: sites.status,
      })
      .from(sites)
      .where(inArray(sites.id, siteIds)),
    db
      .select({ siteId: siteUnlocks.siteId })
      .from(siteUnlocks)
      .where(
        and(
          eq(siteUnlocks.buyerId, viewer.id),
          inArray(siteUnlocks.siteId, siteIds),
          or(isNull(siteUnlocks.expiresAt), gt(siteUnlocks.expiresAt, new Date())),
          ne(siteUnlocks.earningStatus, "reversed")
        )
      ),
    db
      .select({ siteId: creditsLedger.relatedSiteId })
      .from(creditsLedger)
      .where(
        and(
          eq(creditsLedger.userId, viewer.id),
          eq(creditsLedger.type, "unlock_spend"),
          inArray(creditsLedger.relatedSiteId, siteIds)
        )
      ),
    db
      .select({ siteId: orders.siteId })
      .from(orders)
      .where(
        and(
          inArray(orders.siteId, siteIds),
          or(eq(orders.buyerId, viewer.id), eq(orders.sellerId, viewer.id))
        )
      ),
  ]);

  const identitySiteIds = new Set<string>();
  for (const row of walletUnlockRows) identitySiteIds.add(row.siteId);
  for (const row of quotaUnlockRows) if (row.siteId) identitySiteIds.add(row.siteId);
  for (const row of orderRows) identitySiteIds.add(row.siteId);

  for (const site of siteRows) {
    const isOwner = site.ownerId === viewer.id;
    if (site.status !== "approved" && !isOwner && !isAdmin) continue;
    const canSeeIdentity = isOwner || isAdmin || identitySiteIds.has(site.id);
    labels.set(site.id, {
      domain: canSeeIdentity ? (site.domain ?? "****") : (maskDomain(site.domain) ?? "****"),
      niche: site.niche,
    });
  }
  return labels;
}

export interface InquiryInboxRow {
  id: string;
  site_id: string;
  buyer_id: string;
  seller_id: string;
  updated_at: string;
  /** Masked unless the sites_public identity rules above allow the real domain. */
  domain: string;
}

/** Pre-sale inquiries the viewer is a party to, newest activity first. */
export async function dbInquiriesInbox(viewer: DashboardViewer): Promise<InquiryInboxRow[]> {
  if (!validViewer(viewer)) return [];
  const rows = await getDb()
    .select({
      id: inquiries.id,
      siteId: inquiries.siteId,
      buyerId: inquiries.buyerId,
      sellerId: inquiries.sellerId,
      updatedAt: inquiries.updatedAt,
    })
    .from(inquiries)
    .where(or(eq(inquiries.buyerId, viewer.id), eq(inquiries.sellerId, viewer.id)))
    .orderBy(desc(inquiries.updatedAt));

  const labels = await publicSiteLabels(
    Array.from(new Set(rows.map((r) => r.siteId))),
    viewer
  );
  return rows.map((r) => ({
    id: r.id,
    site_id: r.siteId,
    buyer_id: r.buyerId,
    seller_id: r.sellerId,
    updated_at: r.updatedAt.toISOString(),
    domain: labels.get(r.siteId)?.domain ?? "Site",
  }));
}

export interface InquiryDetail {
  id: string;
  site_id: string;
  buyer_id: string;
  seller_id: string;
  /** Null when the listing is no longer visible to this viewer. */
  site: { domain: string; niche: string } | null;
}

/**
 * One inquiry for its buyer or seller only. Null for a malformed id, a
 * missing row, or anyone else — including admins, as before.
 */
export async function dbInquiryDetail(
  id: string,
  viewer: DashboardViewer
): Promise<InquiryDetail | null> {
  if (!isUuid(id) || !validViewer(viewer)) return null;
  const rows = await getDb()
    .select({
      id: inquiries.id,
      siteId: inquiries.siteId,
      buyerId: inquiries.buyerId,
      sellerId: inquiries.sellerId,
    })
    .from(inquiries)
    .where(
      and(
        eq(inquiries.id, id),
        or(eq(inquiries.buyerId, viewer.id), eq(inquiries.sellerId, viewer.id))
      )
    )
    .limit(1);
  const inquiry = rows[0];
  if (!inquiry) return null;

  const labels = await publicSiteLabels([inquiry.siteId], viewer);
  return {
    id: inquiry.id,
    site_id: inquiry.siteId,
    buyer_id: inquiry.buyerId,
    seller_id: inquiry.sellerId,
    site: labels.get(inquiry.siteId) ?? null,
  };
}

export interface MatchInboxRow {
  id: string;
  status: string;
  match_score: number | null;
  initiated_by: string | null;
  /** Other party's domain masked until the exchange is accepted. */
  site_a: { id: string; domain: string } | null;
  site_b: { id: string; domain: string } | null;
}

/**
 * Exchange proposals involving the viewer's own sites, newest first.
 * `hasSites` lets the page keep its "list a site first" empty state.
 */
export async function dbMatchesInbox(
  viewer: DashboardViewer
): Promise<{ hasSites: boolean; matches: MatchInboxRow[] }> {
  if (!validViewer(viewer)) return { hasSites: false, matches: [] };
  const db = getDb();

  const mySites = await db
    .select({ id: sites.id })
    .from(sites)
    .where(eq(sites.ownerId, viewer.id));
  const mySiteIds = mySites.map((s) => s.id);
  if (!mySiteIds.length) return { hasSites: false, matches: [] };

  const rawMatches = await db
    .select({
      id: exchangeMatches.id,
      status: exchangeMatches.status,
      matchScore: exchangeMatches.matchScore,
      initiatedBy: exchangeMatches.initiatedBy,
      siteAId: exchangeMatches.siteAId,
      siteBId: exchangeMatches.siteBId,
    })
    .from(exchangeMatches)
    .where(
      or(
        inArray(exchangeMatches.siteAId, mySiteIds),
        inArray(exchangeMatches.siteBId, mySiteIds)
      )
    )
    .orderBy(desc(exchangeMatches.createdAt));

  const allIds = Array.from(new Set(rawMatches.flatMap((m) => [m.siteAId, m.siteBId])));
  const siteRows = allIds.length
    ? await db
        .select({ id: sites.id, ownerId: sites.ownerId, domain: sites.domain })
        .from(sites)
        .where(inArray(sites.id, allIds))
    : [];
  const siteById = new Map(siteRows.map((s) => [s.id, s]));

  const label = (siteId: string, status: string) => {
    const site = siteById.get(siteId);
    if (!site) return null;
    return {
      id: site.id,
      domain: domainForViewer(
        { owner_id: site.ownerId, domain: site.domain ?? "****" },
        viewer.id,
        status
      ),
    };
  };

  return {
    hasSites: true,
    matches: rawMatches.map((m) => ({
      id: m.id,
      status: m.status,
      // Drizzle returns numeric as a string; the page expects a number.
      match_score: m.matchScore === null ? null : Number(m.matchScore),
      initiated_by: m.initiatedBy,
      site_a: label(m.siteAId, m.status),
      site_b: label(m.siteBId, m.status),
    })),
  };
}

export interface MessageConversationRow {
  id: string;
  status: string;
  /** Real domain: the viewer is a party to this order. */
  domain: string | null;
  unread: boolean;
  last: { body: string; created_at: string };
}

/**
 * Orders the viewer is a party to that have at least one message, with
 * the latest message and the unread flag from their own notifications.
 */
export async function dbMessagesInbox(
  viewer: DashboardViewer
): Promise<MessageConversationRow[]> {
  if (!validViewer(viewer)) return [];
  const db = getDb();

  const orderRows = await db
    .select({
      id: orders.id,
      status: orders.status,
      domain: sites.domain,
    })
    .from(orders)
    .leftJoin(sites, eq(sites.id, orders.siteId))
    .where(or(eq(orders.buyerId, viewer.id), eq(orders.sellerId, viewer.id)))
    .orderBy(desc(orders.updatedAt));
  const orderIds = orderRows.map((o) => o.id);
  if (!orderIds.length) return [];

  const [lastMessages, unreadNotifs] = await Promise.all([
    // One (the most recent) message per order, scoped to the viewer's
    // own orders above — never a bare messages scan.
    db
      .selectDistinctOn([messages.orderId], {
        orderId: messages.orderId,
        body: messages.body,
        createdAt: messages.createdAt,
      })
      .from(messages)
      .where(inArray(messages.orderId, orderIds))
      .orderBy(messages.orderId, desc(messages.createdAt), desc(messages.id)),
    db
      .select({ link: notifications.link })
      .from(notifications)
      .where(
        and(
          eq(notifications.userId, viewer.id),
          eq(notifications.type, "message"),
          eq(notifications.read, false)
        )
      ),
  ]);

  const unreadOrderIds = new Set(
    unreadNotifs.map((n) => n.link?.split("/").pop()).filter(Boolean)
  );
  const lastByOrder = new Map(lastMessages.map((m) => [m.orderId, m]));

  return orderRows.flatMap((o) => {
    const last = lastByOrder.get(o.id);
    if (!last) return [];
    return [
      {
        id: o.id,
        status: o.status,
        domain: o.domain,
        unread: unreadOrderIds.has(o.id),
        last: { body: last.body, created_at: last.createdAt.toISOString() },
      },
    ];
  });
}

export interface OrderMessagesHeader {
  id: string;
  status: string;
  target_url: string;
  /** Real domain: the viewer is a party to this order. */
  domain: string | null;
}

/**
 * Header for one order's chat, for its buyer or seller only. Null for a
 * malformed id, a missing row, or anyone else — including admins.
 */
export async function dbOrderMessagesHeader(
  orderId: string,
  viewer: DashboardViewer
): Promise<OrderMessagesHeader | null> {
  if (!isUuid(orderId) || !validViewer(viewer)) return null;
  const rows = await getDb()
    .select({
      id: orders.id,
      status: orders.status,
      targetUrl: orders.targetUrl,
      domain: sites.domain,
    })
    .from(orders)
    .leftJoin(sites, eq(sites.id, orders.siteId))
    .where(
      and(
        eq(orders.id, orderId),
        or(eq(orders.buyerId, viewer.id), eq(orders.sellerId, viewer.id))
      )
    )
    .limit(1);
  const order = rows[0];
  if (!order) return null;
  return {
    id: order.id,
    status: order.status,
    target_url: order.targetUrl,
    domain: order.domain,
  };
}

export interface SupportTicketRow {
  id: string;
  subject: string;
  status: string;
  updated_at: string;
}

/** The viewer's own support tickets, newest activity first. */
export async function dbMySupportTickets(
  viewer: DashboardViewer
): Promise<SupportTicketRow[]> {
  if (!validViewer(viewer)) return [];
  const rows = await getDb()
    .select({
      id: supportTickets.id,
      subject: supportTickets.subject,
      status: supportTickets.status,
      updatedAt: supportTickets.updatedAt,
    })
    .from(supportTickets)
    .where(eq(supportTickets.userId, viewer.id))
    .orderBy(desc(supportTickets.updatedAt));
  return rows.map((r) => ({
    id: r.id,
    subject: r.subject,
    status: r.status,
    updated_at: r.updatedAt.toISOString(),
  }));
}

export interface SupportTicketDetail {
  id: string;
  subject: string;
  status: string;
  messages: {
    id: string;
    sender_type: string;
    sender_name: string;
    body: string;
    created_at: string;
  }[];
}

/**
 * One of the viewer's own tickets with its messages. Ownership is part
 * of the ticket query itself (the old RLS policy), and messages are
 * read only after that check passes. Null for a malformed id, a missing
 * row, a guest ticket, or someone else's ticket.
 */
export async function dbMySupportTicket(
  id: string,
  viewer: DashboardViewer
): Promise<SupportTicketDetail | null> {
  if (!isUuid(id) || !validViewer(viewer)) return null;
  const db = getDb();
  const rows = await db
    .select({
      id: supportTickets.id,
      subject: supportTickets.subject,
      status: supportTickets.status,
    })
    .from(supportTickets)
    .where(and(eq(supportTickets.id, id), eq(supportTickets.userId, viewer.id)))
    .limit(1);
  const ticket = rows[0];
  if (!ticket) return null;

  const messageRows = await db
    .select({
      id: supportTicketMessages.id,
      senderType: supportTicketMessages.senderType,
      senderName: supportTicketMessages.senderName,
      body: supportTicketMessages.body,
      createdAt: supportTicketMessages.createdAt,
    })
    .from(supportTicketMessages)
    .where(eq(supportTicketMessages.ticketId, ticket.id))
    .orderBy(asc(supportTicketMessages.createdAt));

  return {
    id: ticket.id,
    subject: ticket.subject,
    status: ticket.status,
    messages: messageRows.map((m) => ({
      id: m.id,
      sender_type: m.senderType,
      // The staff member's real name never leaves the server.
      sender_name: m.senderType === "admin" ? "LinkLazy Support" : m.senderName,
      body: m.body,
      created_at: m.createdAt.toISOString(),
    })),
  };
}
