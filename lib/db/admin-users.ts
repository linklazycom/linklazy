import { randomUUID } from "node:crypto";
import { hashPassword } from "better-auth/crypto";
import { asc, desc, eq, inArray } from "drizzle-orm";
import { authAccount, authSession, authUser } from "@/lib/auth/schema";
import { getDb } from "./client";
import {
  adminLogs,
  disputes,
  orders,
  profiles,
  sites,
  supportTickets,
  walletLedger,
  withdrawalRequests,
} from "./schema";

/**
 * Admin user management on AdminBolt PG (migration Batch 9B) — the
 * better-auth/PG equivalent of the Supabase `auth.admin.*` calls in
 * app/api/admin/users/**, campaigns and sites/bulk-import.
 *
 * Callers lazy-import this module only when AUTH_PG=on (see
 * lib/db/flag.ts), so pg/better-auth never load on the Supabase path,
 * which stays byte-for-byte the fallback. There is no fallback on PG
 * error: silently writing to Supabase instead would split identity
 * state across two databases.
 *
 * Mapping from Supabase auth.admin:
 *   listUsers      -> SELECT on better-auth "user" (email/email_verified)
 *   getUserById    -> SELECT one "user" row
 *   createUser     -> INSERT "user" + credential "account" (better-auth
 *                     password hash) + profiles + admin_logs, one tx.
 *                     Direct inserts (not auth.api.signUpEmail) so the
 *                     signup-closed gate in lib/auth/index.ts cannot
 *                     block an admin creating an account, matching the
 *                     old created_by_admin trigger bypass.
 *   updateUserById(email_confirm)   -> "user".email_verified = true
 *   updateUserById(ban_duration)    -> profiles.is_banned + DELETE all
 *                     "session" rows (immediate logout). better-auth
 *                     core has no ban field without the admin plugin;
 *                     login itself is not blocked, but the dashboard/
 *                     admin layouts and requireAdmin refuse banned
 *                     users in AUTH_PG mode, so app access is locked.
 *   deleteUser     -> DELETE "user" (session/account cascade) +
 *                     profiles, one tx; FK violations surface as an
 *                     error so the route can answer 409 like before.
 *
 * Return shapes mirror the Supabase rows the admin UI already consumes
 * (snake_case, ISO strings).
 */

type Db = ReturnType<typeof getDb>;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

function iso(value: Date | null): string | null {
  return value instanceof Date ? value.toISOString() : null;
}

async function logAdmin(
  tx: Tx,
  adminId: string,
  action: string,
  targetId: string,
  metadata?: Record<string, unknown>
): Promise<void> {
  await tx.insert(adminLogs).values({
    adminId,
    action,
    targetTable: "profiles",
    targetId,
    metadata: metadata ?? null,
  });
}

/** auth.admin.listUsers equivalent: id -> email / email_verified maps. */
export async function listAuthUsersPg(): Promise<{
  emails: Map<string, string>;
  emailConfirmed: Map<string, boolean>;
}> {
  const rows = await getDb()
    .select({ id: authUser.id, email: authUser.email, emailVerified: authUser.emailVerified })
    .from(authUser);
  const emails = new Map<string, string>();
  const emailConfirmed = new Map<string, boolean>();
  for (const row of rows) {
    if (row.email) emails.set(row.id, row.email);
    emailConfirmed.set(row.id, row.emailVerified === true);
  }
  return { emails, emailConfirmed };
}

/** auth.admin.getUserById equivalent (email only, as callers use). */
export async function getAuthUserEmailPg(userId: string): Promise<string | null> {
  const [row] = await getDb()
    .select({ email: authUser.email })
    .from(authUser)
    .where(eq(authUser.id, userId))
    .limit(1);
  return row?.email ?? null;
}

const profileListColumns = {
  id: profiles.id,
  full_name: profiles.fullName,
  role: profiles.role,
  is_suspended: profiles.isSuspended,
  is_flagged: profiles.isFlagged,
  flag_reason: profiles.flagReason,
  is_banned: profiles.isBanned,
  banned_reason: profiles.bannedReason,
  seller_tier: profiles.sellerTier,
  wallet_balance: profiles.walletBalance,
};

/** GET /api/admin/users — profiles merged with auth email/confirmation. */
export async function listUsersPg() {
  const [rows, { emails, emailConfirmed }] = await Promise.all([
    getDb().select(profileListColumns).from(profiles).orderBy(asc(profiles.fullName)),
    listAuthUsersPg(),
  ]);
  return rows.map((p) => ({
    ...p,
    email: emails.get(p.id) ?? null,
    email_confirmed: emailConfirmed.get(p.id) ?? false,
  }));
}

/** GET /api/admin/users/search — name/role/email rows, caller filters. */
export async function searchUsersPg() {
  const [rows, { emails }] = await Promise.all([
    getDb()
      .select({ id: profiles.id, full_name: profiles.fullName, role: profiles.role })
      .from(profiles)
      .orderBy(asc(profiles.fullName))
      .limit(500),
    listAuthUsersPg(),
  ]);
  return rows.map((p) => ({ ...p, email: emails.get(p.id) ?? null }));
}

/**
 * POST /api/admin/users — auth.admin.createUser equivalent.
 * Returns { userId } or { error } (duplicate email etc.), never throws
 * for an expected failure so the route can answer 400 like before.
 */
export async function createUserPg(input: {
  adminId: string;
  email: string;
  fullName: string;
  role: "buyer" | "seller" | "both" | "admin";
  tempPassword: string;
}): Promise<{ userId: string } | { error: string }> {
  const userId = randomUUID();
  try {
    const passwordHash = await hashPassword(input.tempPassword);
    await getDb().transaction(async (tx) => {
      await tx.insert(authUser).values({
        id: userId,
        name: input.fullName,
        email: input.email,
        emailVerified: true,
      });
      await tx.insert(authAccount).values({
        accountId: userId,
        providerId: "credential",
        userId,
        password: passwordHash,
      });
      await tx.insert(profiles).values({ id: userId, fullName: input.fullName, role: input.role });
      await logAdmin(tx, input.adminId, "user_created", userId, {
        email: input.email,
        role: input.role,
      });
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Could not create user.";
    return { error: /duplicate|unique/i.test(message) ? "A user with this email already exists." : message };
  }
  return { userId };
}

/** POST /api/admin/users/[id]/ban — ban_duration + profiles flag + log. */
export async function setUserBannedPg(input: {
  adminId: string;
  targetId: string;
  banned: boolean;
  reason?: string | null;
}): Promise<void> {
  await getDb().transaction(async (tx) => {
    await tx
      .update(profiles)
      .set({
        isBanned: input.banned,
        bannedReason: input.banned ? input.reason ?? null : null,
        bannedAt: input.banned ? new Date() : null,
        bannedBy: input.banned ? input.adminId : null,
      })
      .where(eq(profiles.id, input.targetId));
    // Immediate logout: kill every live better-auth session.
    if (input.banned) {
      await tx.delete(authSession).where(eq(authSession.userId, input.targetId));
    }
    await logAdmin(tx, input.adminId, input.banned ? "user_banned" : "user_unbanned", input.targetId, {
      reason: input.reason,
    });
  });
}

/** POST /api/admin/users/[id]/flag — profiles flag + log. */
export async function setUserFlaggedPg(input: {
  adminId: string;
  targetId: string;
  flagged: boolean;
  reason?: string | null;
}): Promise<void> {
  await getDb().transaction(async (tx) => {
    await tx
      .update(profiles)
      .set({
        isFlagged: input.flagged,
        flagReason: input.flagged ? input.reason ?? null : null,
        flaggedAt: input.flagged ? new Date() : null,
        flaggedBy: input.flagged ? input.adminId : null,
      })
      .where(eq(profiles.id, input.targetId));
    await logAdmin(tx, input.adminId, input.flagged ? "user_flagged" : "user_unflagged", input.targetId, {
      reason: input.reason,
    });
  });
}

/** POST /api/admin/users/[id]/suspend — profiles flag + log. */
export async function setUserSuspendedPg(input: {
  adminId: string;
  targetId: string;
  suspended: boolean;
}): Promise<void> {
  await getDb().transaction(async (tx) => {
    await tx
      .update(profiles)
      .set({ isSuspended: input.suspended })
      .where(eq(profiles.id, input.targetId));
    if (input.suspended) {
      await tx.delete(authSession).where(eq(authSession.userId, input.targetId));
    }
    await logAdmin(
      tx,
      input.adminId,
      input.suspended ? "user_suspended" : "user_unsuspended",
      input.targetId
    );
  });
}

/**
 * POST /api/admin/users/[id]/verify — email_confirm equivalent.
 * Returns an ISO timestamp when the address is (now) verified, else
 * null if no such auth user exists.
 */
export async function verifyUserEmailPg(input: {
  adminId: string;
  targetId: string;
}): Promise<string | null> {
  return getDb().transaction(async (tx) => {
    const updated = await tx
      .update(authUser)
      .set({ emailVerified: true, updatedAt: new Date() })
      .where(eq(authUser.id, input.targetId))
      .returning({ id: authUser.id });
    if (!updated.length) return null;
    await logAdmin(tx, input.adminId, "user_email_verified", input.targetId);
    return new Date().toISOString();
  });
}

/**
 * DELETE /api/admin/users/[id] — auth.admin.deleteUser equivalent.
 * Log first (target_id must reference an existing profile), then
 * delete auth user + profile in one tx. Throws on FK violation so the
 * route can answer 409; the log row rolls back with the tx, unlike
 * the Supabase path where it survived a failed delete — acceptable,
 * and arguably cleaner (no "deleted" log for a user who still exists).
 */
export async function deleteUserPg(input: { adminId: string; targetId: string }): Promise<void> {
  await getDb().transaction(async (tx) => {
    await logAdmin(tx, input.adminId, "user_deleted", input.targetId);
    await tx.delete(authUser).where(eq(authUser.id, input.targetId));
    await tx.delete(profiles).where(eq(profiles.id, input.targetId));
  });
}

/** GET /api/admin/users/[id]/activity — same payload as the Supabase route. */
export async function getUserActivityPg(userId: string) {
  const db = getDb();
  const [profile] = await db
    .select({ ...profileListColumns, created_at: profiles.createdAt })
    .from(profiles)
    .where(eq(profiles.id, userId))
    .limit(1);
  if (!profile) return null;

  const orderColumns = {
    id: orders.id,
    site_id: orders.siteId,
    status: orders.status,
    order_type: orders.orderType,
    price_amount: orders.priceAmount,
    created_at: orders.createdAt,
    domain: sites.domain,
  };
  const shapeOrders = (rows: (typeof orderColumns extends never ? never : {
    id: string; site_id: string; status: string; order_type: string;
    price_amount: number | null; created_at: Date; domain: string | null;
  })[]) =>
    rows.map(({ domain, created_at, ...rest }) => ({
      ...rest,
      created_at: iso(created_at),
      sites: { domain },
    }));

  const [email, siteRows, buyerOrders, sellerOrders, disputeRows, ledger, withdrawals, tickets] =
    await Promise.all([
      getAuthUserEmailPg(userId),
      db
        .select({
          id: sites.id, domain: sites.domain, niche: sites.niche, status: sites.status,
          da: sites.da, dr: sites.dr, dr_verified: sites.drVerified, created_at: sites.createdAt,
        })
        .from(sites)
        .where(eq(sites.ownerId, userId))
        .orderBy(desc(sites.createdAt))
        .limit(50),
      db.select(orderColumns).from(orders)
        .leftJoin(sites, eq(orders.siteId, sites.id))
        .where(eq(orders.buyerId, userId))
        .orderBy(desc(orders.createdAt)).limit(50),
      db.select(orderColumns).from(orders)
        .leftJoin(sites, eq(orders.siteId, sites.id))
        .where(eq(orders.sellerId, userId))
        .orderBy(desc(orders.createdAt)).limit(50),
      db
        .select({
          id: disputes.id, order_id: disputes.orderId, status: disputes.status,
          reason: disputes.reason, created_at: disputes.createdAt,
        })
        .from(disputes)
        .where(eq(disputes.raisedBy, userId))
        .orderBy(desc(disputes.createdAt))
        .limit(50),
      db
        .select({
          id: walletLedger.id, type: walletLedger.type, amount: walletLedger.amount,
          balance_after: walletLedger.balanceAfter, notes: walletLedger.notes,
          created_at: walletLedger.createdAt,
        })
        .from(walletLedger)
        .where(eq(walletLedger.userId, userId))
        .orderBy(desc(walletLedger.createdAt))
        .limit(50),
      db
        .select({
          id: withdrawalRequests.id, amount: withdrawalRequests.amount,
          status: withdrawalRequests.status, bkash_number: withdrawalRequests.bkashNumber,
          method: withdrawalRequests.method, account_number: withdrawalRequests.accountNumber,
          account_name: withdrawalRequests.accountName, bank_name: withdrawalRequests.bankName,
          created_at: withdrawalRequests.requestedAt,
        })
        .from(withdrawalRequests)
        .where(eq(withdrawalRequests.userId, userId))
        .orderBy(desc(withdrawalRequests.requestedAt))
        .limit(50),
      db
        .select({
          id: supportTickets.id, subject: supportTickets.subject,
          status: supportTickets.status, created_at: supportTickets.createdAt,
        })
        .from(supportTickets)
        .where(eq(supportTickets.userId, userId))
        .orderBy(desc(supportTickets.createdAt))
        .limit(50),
    ]);

  const withIso = <T extends { created_at: Date }>(rows: T[]) =>
    rows.map((r) => ({ ...r, created_at: iso(r.created_at) }));

  return {
    profile: { ...profile, created_at: iso(profile.created_at), email },
    sites: withIso(siteRows),
    buyerOrders: shapeOrders(buyerOrders),
    sellerOrders: shapeOrders(sellerOrders),
    disputes: withIso(disputeRows),
    walletLedger: withIso(ledger),
    withdrawals: withIso(withdrawals),
    supportTickets: withIso(tickets),
  };
}

/** Recipient profiles for admin campaigns (role segment), PG variant. */
export async function campaignRecipientsPg(segmentRole: "all" | "buyer" | "seller") {
  const db = getDb();
  const base = db
    .select({ id: profiles.id, full_name: profiles.fullName, role: profiles.role })
    .from(profiles);
  const rows =
    segmentRole === "buyer"
      ? await base.where(inArray(profiles.role, ["buyer", "both"]))
      : segmentRole === "seller"
        ? await base.where(inArray(profiles.role, ["seller", "both"]))
        : await base.where(inArray(profiles.role, ["buyer", "seller", "both"]));
  const { emails } = await listAuthUsersPg();
  return rows
    .map((p) => ({ id: p.id, email: emails.get(p.id) ?? "" }))
    .filter((r) => r.email);
}

/** Email -> account map for admin sites bulk-import, PG variant. */
export async function ownerEmailMapPg(): Promise<
  Map<string, { id: string; full_name: string | null }>
> {
  const [rows, { emails }] = await Promise.all([
    getDb().select({ id: profiles.id, full_name: profiles.fullName }).from(profiles),
    listAuthUsersPg(),
  ]);
  const nameById = new Map(rows.map((p) => [p.id, p.full_name] as const));
  const map = new Map<string, { id: string; full_name: string | null }>();
  for (const [id, email] of emails) {
    map.set(email.trim().toLowerCase(), { id, full_name: nameById.get(id) ?? null });
  }
  return map;
}
