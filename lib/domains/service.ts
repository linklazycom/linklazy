import { and, count, desc, eq, ilike, inArray, type SQL } from "drizzle-orm";
import { getDb } from "@/lib/db/client";
import { adminLogs, customDomains, profiles } from "@/lib/db/schema";
import { authUser } from "@/lib/auth/schema";
import { CUSTOM_DOMAINS_UNAVAILABLE_MESSAGE } from "@/lib/domains/availability";
import { clearDomainCache } from "@/lib/domains/resolve";
import { getLinkBlocklist, ownHosts } from "@/lib/links/server";
import { validateDestinationUrl } from "@/lib/links/url";
import type { ServiceResult } from "@/lib/links/service";

/**
 * Custom domains on AdminBolt PostgreSQL (Batch E1). Server-only.
 *
 * Provisioning is disabled — see lib/domains/availability.ts and
 * docs/custom-domains-adminbolt.md. Adding, verifying and marking a
 * domain active answer 503 and write nothing; there is no hosting-API
 * client and no hosting env left in this subsystem. What still works is
 * everything that is only a database row: owners can see their existing
 * domains, edit the bare-domain redirect and remove a domain; admins can
 * list, disable, re-enable and delete. Existing rows are never touched
 * by the disable itself.
 *
 * There is no RLS in front of PG, so the rules are explicit: user
 * reads/writes are scoped to the owner's id, admin entry points re-check
 * role/ban/suspension in PG profiles on top of the caller's guard and
 * write their audit log in the same transaction. The verification token
 * is never selected here (nothing can verify a domain right now, and a
 * token that is not read cannot leak). Raw DB errors never reach a caller.
 */

const fail = (status: number, error: string, field?: string): { ok: false; status: number; error: string; field?: string } => ({ ok: false, status, error, field });
const unavailable = () => fail(503, CUSTOM_DOMAINS_UNAVAILABLE_MESSAGE);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function isUuid(value: string): boolean {
  return UUID_RE.test(value);
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&");
}

const domainColumns = {
  id: customDomains.id,
  user_id: customDomains.userId,
  hostname: customDomains.hostname,
  status: customDomains.status,
  root_redirect_url: customDomains.rootRedirectUrl,
  verified_at: customDomains.verifiedAt,
  connected_at: customDomains.connectedAt,
  last_checked_at: customDomains.lastCheckedAt,
  last_error: customDomains.lastError,
  disabled_note: customDomains.disabledNote,
  created_at: customDomains.createdAt,
};

export interface DomainRow {
  id: string; user_id: string; hostname: string; status: string;
  root_redirect_url: string | null; verified_at: string | null; connected_at: string | null;
  last_checked_at: string | null; last_error: string | null; disabled_note: string | null;
  created_at: string;
}

function toDomainRow(
  r: Omit<DomainRow, "verified_at" | "connected_at" | "last_checked_at" | "created_at"> & {
    verified_at: Date | null; connected_at: Date | null; last_checked_at: Date | null; created_at: Date;
  }
): DomainRow {
  return {
    ...r,
    verified_at: r.verified_at?.toISOString() ?? null,
    connected_at: r.connected_at?.toISOString() ?? null,
    last_checked_at: r.last_checked_at?.toISOString() ?? null,
    created_at: r.created_at.toISOString(),
  };
}

/** PG re-check for admin entry points: role from profiles, never the session claim alone. */
async function isPgAdmin(userId: string): Promise<boolean> {
  if (!isUuid(userId)) return false;
  const [row] = await getDb()
    .select({ role: profiles.role, isBanned: profiles.isBanned, isSuspended: profiles.isSuspended })
    .from(profiles)
    .where(eq(profiles.id, userId))
    .limit(1);
  return row?.role === "admin" && !row.isBanned && !row.isSuspended;
}

async function load(id: string, userId: string | null) {
  if (!isUuid(id) || (userId && !isUuid(userId))) return null;
  const [row] = await getDb()
    .select(domainColumns)
    .from(customDomains)
    .where(userId ? and(eq(customDomains.id, id), eq(customDomains.userId, userId)) : eq(customDomains.id, id))
    .limit(1);
  return row ? toDomainRow(row) : null;
}

// ---------------------------------------------------------------- reads

/** The owner's existing domains for /dashboard/domains, newest first. */
export async function listDomainsForUser(userId: string): Promise<DomainRow[]> {
  if (!isUuid(userId)) return [];
  const rows = await getDb()
    .select(domainColumns)
    .from(customDomains)
    .where(eq(customDomains.userId, userId))
    .orderBy(desc(customDomains.createdAt));
  return rows.map(toDomainRow);
}

/** Admin list for /admin/domains, or null when the viewer is not a PG admin. */
export async function listDomainsForAdmin(
  adminId: string,
  input: { q: string; status: string | undefined; page: number; pageSize: number }
) {
  if (!(await isPgAdmin(adminId))) return null;
  const db = getDb();
  const conditions: SQL[] = [];
  if (input.q) conditions.push(ilike(customDomains.hostname, `%${escapeLike(input.q)}%`));
  if (input.status) conditions.push(eq(customDomains.status, input.status));
  const where = conditions.length ? and(...conditions) : undefined;

  const [rows, [counted], [waiting]] = await Promise.all([
    db
      .select({ ...domainColumns, recheck_failures: customDomains.recheckFailures, last_recheck_at: customDomains.lastRecheckAt })
      .from(customDomains)
      .where(where)
      .orderBy(desc(customDomains.createdAt))
      .limit(input.pageSize)
      .offset((input.page - 1) * input.pageSize),
    db.select({ n: count() }).from(customDomains).where(where),
    db.select({ n: count() }).from(customDomains).where(eq(customDomains.status, "verified")),
  ]);

  const ownerIds = Array.from(new Set(rows.map((r) => r.user_id)));
  const owners = ownerIds.length
    ? await db
        .select({ id: profiles.id, full_name: profiles.fullName, email: authUser.email })
        .from(profiles)
        .leftJoin(authUser, eq(authUser.id, profiles.id))
        .where(inArray(profiles.id, ownerIds))
    : [];
  return {
    rows: rows.map((r) => ({
      ...toDomainRow(r),
      recheck_failures: r.recheck_failures,
      last_recheck_at: r.last_recheck_at?.toISOString() ?? null,
    })),
    count: counted?.n ?? 0,
    waiting: waiting?.n ?? 0,
    owners,
  };
}

// ---------------------------------------------------------------- provisioning (off)

/** Disabled: no row is created. See lib/domains/availability.ts. */
export async function addDomain(_userId: string, _isAdmin: boolean, _rawHostname: string): Promise<ServiceResult<DomainRow>> {
  return unavailable();
}

/** Disabled: no DNS check runs and no row changes status. */
export async function verifyDomainNow(_userId: string, _id: string): Promise<ServiceResult<DomainRow>> {
  return unavailable();
}

// ---------------------------------------------------------------- owner writes

export async function updateDomainRoot(userId: string, id: string, rawUrl: string | null): Promise<ServiceResult<DomainRow>> {
  const row = await load(id, userId);
  if (!row) return fail(404, "Domain not found.");
  let root: string | null = null;
  if (rawUrl && rawUrl.trim()) {
    const blocklist = await getLinkBlocklist();
    const v = validateDestinationUrl(rawUrl, { ownHosts: ownHosts(), blockedDomains: blocklist.domains });
    if (!v.ok) return fail(400, v.message, "root_redirect_url");
    // A landing redirect that points back at the same custom domain would loop.
    if (v.host === row.hostname) return fail(400, "The landing page cannot be this same domain.", "root_redirect_url");
    root = v.url;
  }
  try {
    const [data] = await getDb()
      .update(customDomains)
      .set({ rootRedirectUrl: root, updatedAt: new Date() })
      .where(and(eq(customDomains.id, id), eq(customDomains.userId, userId)))
      .returning(domainColumns);
    if (!data) return fail(500, "Could not save changes. Please try again.");
    clearDomainCache();
    return { ok: true, data: toDomainRow(data) };
  } catch {
    return fail(500, "Could not save changes. Please try again.");
  }
}

/** The owner removes their own domain row. There is no hosting project to detach it from. */
export async function removeDomain(userId: string, id: string): Promise<ServiceResult<null>> {
  if (!isUuid(id)) return fail(404, "Domain not found.");
  try {
    const data = await getDb()
      .delete(customDomains)
      .where(and(eq(customDomains.id, id), eq(customDomains.userId, userId)))
      .returning({ id: customDomains.id });
    if (data.length === 0) return fail(404, "Domain not found.");
    clearDomainCache();
    return { ok: true, data: null };
  } catch {
    return fail(500, "Could not remove the domain.");
  }
}

// ---------------------------------------------------------------- admin writes

/**
 * Admin: switch a domain off or back on. "mark_active" is provisioning,
 * so it answers 503 while the feature is off — an admin cannot make a
 * hostname serve traffic by flipping a status. Batch F: only a disabled
 * row can be re-enabled, and it returns to "verified" only when a TXT
 * ownership check is actually recorded (verified_at); otherwise it goes
 * back to "pending". It never returns straight to "active".
 */
export async function adminSetDomainStatus(
  adminId: string,
  id: string,
  action: "disable" | "enable" | "mark_active",
  note: string | null
): Promise<ServiceResult<DomainRow>> {
  if (!(await isPgAdmin(adminId))) return fail(403, "Forbidden");
  if (action === "mark_active") return unavailable();
  const row = await load(id, null);
  if (!row) return fail(404, "Domain not found.");

  if (action === "enable" && row.status !== "disabled") return fail(400, "Only a disabled domain can be re-enabled.");
  const now = new Date();
  const patch: Partial<typeof customDomains.$inferInsert> =
    action === "disable"
      ? { status: "disabled", disabledNote: note?.slice(0, 300) ?? null, updatedAt: now }
      : {
          status: row.verified_at ? "verified" : "pending",
          disabledNote: null,
          updatedAt: now,
          lastError: "Re-enabled by an administrator. Custom-domain connection is not available right now.",
        };
  try {
    const data = await getDb().transaction(async (tx) => {
      const [updated] = await tx.update(customDomains).set(patch).where(eq(customDomains.id, id)).returning(domainColumns);
      await tx.insert(adminLogs).values({
        adminId,
        action: `domain_${action}`,
        targetTable: "custom_domains",
        targetId: id,
        metadata: { note: note ?? null },
      });
      return updated;
    });
    if (!data) return fail(500, "Could not update the domain.");
    clearDomainCache();
    return { ok: true, data: toDomainRow(data) };
  } catch {
    return fail(500, "Could not update the domain.");
  }
}

/** Admin delete, audit log in the same transaction. */
export async function adminRemoveDomain(adminId: string, id: string): Promise<ServiceResult<null>> {
  if (!(await isPgAdmin(adminId))) return fail(403, "Forbidden");
  if (!isUuid(id)) return fail(404, "Domain not found.");
  try {
    const removed = await getDb().transaction(async (tx) => {
      const data = await tx.delete(customDomains).where(eq(customDomains.id, id)).returning({ id: customDomains.id });
      if (data.length === 0) return false;
      await tx.insert(adminLogs).values({
        adminId,
        action: "domain_delete",
        targetTable: "custom_domains",
        targetId: id,
        metadata: {},
      });
      return true;
    });
    if (!removed) return fail(404, "Domain not found.");
    clearDomainCache();
    return { ok: true, data: null };
  } catch {
    return fail(500, "Could not remove the domain.");
  }
}
