import { randomBytes, randomUUID } from "node:crypto";
import { hashPassword } from "better-auth/crypto";
import { asc, desc, eq, inArray } from "drizzle-orm";
import { authAccount, authSession, authUser } from "@/lib/auth/schema";
import { requireActiveAdminTx } from "./admin-money";
import { getDb } from "./client";
import { MoneyError } from "./money/wallet";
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
 * Admin user management on AdminBolt PostgreSQL (Batch D part 3: the
 * only path). Identity lives in the better-auth "user" / "account" /
 * "session" tables, app state in profiles; routes lazy-import this
 * module behind the DB flag checks so pg/better-auth never load at
 * route import time, and there is no other-database fallback.
 *
 * Every privileged write re-checks the acting admin inside its
 * transaction (requireActiveAdminTx: role = admin, not banned, not
 * suspended, profile row locked), locks the target row where one is
 * updated, and writes its admin_logs row in the same transaction, so
 * a change and its audit trail commit or roll back together and a
 * missing target is a 404 instead of a silent no-op log entry.
 *
 *   createUser  -> INSERT "user" + credential "account" (better-auth
 *                  password hash) + profiles + admin_logs, one tx.
 *                  Direct inserts (not auth.api.signUpEmail) so the
 *                  signup-closed gate in lib/auth/index.ts cannot
 *                  block an admin creating an account while public
 *                  signup stays closed — the original admin capability.
 *   verify      -> "user".email_verified = true
 *   ban/suspend -> profiles flag + DELETE all "session" rows
 *                  (immediate logout). better-auth core has no ban
 *                  field without the admin plugin, so a banned user
 *                  can still authenticate, but the guards/layouts and
 *                  these admin checks refuse banned/suspended
 *                  accounts; existing sessions do not survive.
 *   deleteUser  -> DELETE "user" (session/account cascade) +
 *                  profiles, one tx; FK violations surface as an
 *                  error so the route can answer 409 like before.
 *
 * Return shapes mirror the snake_case rows the admin UI consumes
 * (ISO strings). Callers in other batches (campaigns, bulk-import,
 * cron) keep their existing export signatures.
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

/** Lock the target profile FOR UPDATE; a missing user is a 404. */
async function lockTargetProfileTx(tx: Tx, targetId: string): Promise<void> {
  const rows = await tx
    .select({ id: profiles.id })
    .from(profiles)
    .where(eq(profiles.id, targetId))
    .for("update");
  if (!rows[0]) throw new MoneyError("User not found", 404, "not_found");
}

/** better-auth user list: id -> email / email_verified maps. */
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

/** One better-auth user email (email only, as callers use). */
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
 * POST /api/admin/users — admin-created account, signup gate aside.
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
  // better-auth looks logins up by normalised email; store it that way.
  const email = input.email.trim().toLowerCase();
  try {
    const passwordHash = await hashPassword(input.tempPassword);
    await getDb().transaction(async (tx) => {
      await requireActiveAdminTx(tx, input.adminId);
      await tx.insert(authUser).values({
        id: userId,
        name: input.fullName,
        email,
        emailVerified: true,
      });
      await tx.insert(authAccount).values({
        accountId: userId,
        providerId: "credential",
        userId,
        password: passwordHash,
      });
      // Same 12-hex referral code family as public signup, checked
      // for a collision inside this transaction.
      let referralCode: string | null = null;
      for (let attempt = 0; attempt < 10 && !referralCode; attempt++) {
        const candidate = randomBytes(6).toString("hex");
        const [taken] = await tx
          .select({ id: profiles.id })
          .from(profiles)
          .where(eq(profiles.referralCode, candidate))
          .limit(1);
        if (!taken) referralCode = candidate;
      }
      await tx.insert(profiles).values({
        id: userId,
        fullName: input.fullName,
        role: input.role,
        referralCode,
      });
      // Email and role only — never the temporary password.
      await logAdmin(tx, input.adminId, "user_created", userId, { email, role: input.role });
    });
  } catch (err) {
    if (err instanceof MoneyError) throw err;
    // Unique-violation (23505, possibly wrapped by the driver) is the
    // one expected failure; raw DB messages never reach the client.
    const cause = (err as { cause?: { code?: string } } | null)?.cause;
    const code = (err as { code?: string } | null)?.code ?? cause?.code;
    const message = err instanceof Error ? err.message : "";
    return {
      error:
        code === "23505" || /duplicate|unique/i.test(message)
          ? "A user with this email already exists."
          : "Could not create user.",
    };
  }
  return { userId };
}

/** POST /api/admin/users/[id]/ban — profiles flag + session revocation + log. */
export async function setUserBannedPg(input: {
  adminId: string;
  targetId: string;
  banned: boolean;
  reason?: string | null;
}): Promise<void> {
  await getDb().transaction(async (tx) => {
    await requireActiveAdminTx(tx, input.adminId);
    await lockTargetProfileTx(tx, input.targetId);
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
    await requireActiveAdminTx(tx, input.adminId);
    await lockTargetProfileTx(tx, input.targetId);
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
    await requireActiveAdminTx(tx, input.adminId);
    await lockTargetProfileTx(tx, input.targetId);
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
 * POST /api/admin/users/[id]/verify — mark the better-auth email verified.
 * Returns an ISO timestamp when the address is (now) verified, else
 * null if no such auth user exists.
 */
export async function verifyUserEmailPg(input: {
  adminId: string;
  targetId: string;
}): Promise<string | null> {
  return getDb().transaction(async (tx) => {
    await requireActiveAdminTx(tx, input.adminId);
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
 * DELETE /api/admin/users/[id] — delete auth user + profile.
 * Log and delete the auth user + profile in one tx. Throws on FK violation so the
 * route can answer 409; the log row rolls back with the tx, unlike
 * a separate pre-delete log that survived a failed delete — acceptable,
 * and arguably cleaner (no "deleted" log for a user who still exists).
 */
export async function deleteUserPg(input: { adminId: string; targetId: string }): Promise<void> {
  await getDb().transaction(async (tx) => {
    await requireActiveAdminTx(tx, input.adminId);
    await lockTargetProfileTx(tx, input.targetId);
    await logAdmin(tx, input.adminId, "user_deleted", input.targetId);
    await tx.delete(authUser).where(eq(authUser.id, input.targetId));
    await tx.delete(profiles).where(eq(profiles.id, input.targetId));
  });
}

/** GET /api/admin/users/[id]/activity — investigation payload. */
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
