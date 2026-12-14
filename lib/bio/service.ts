import { and, asc, count, desc, eq, ilike, inArray, or, sql, type SQL } from "drizzle-orm";
import { getDb } from "@/lib/db/client";
import { adminLogs, bioLinks, bioPages, profiles } from "@/lib/db/schema";
import { authUser } from "@/lib/auth/schema";
import { validateSlug } from "@/lib/links/slug";
import { getLinkBlocklist, getLinkLimits, ownHosts } from "@/lib/links/server";
import { cleanBioText, validateAvatarUrl, validateBioLink, validateDisplayName, validateTheme } from "@/lib/bio/rules";
import type { ServiceResult, UserCtx } from "@/lib/links/service";

/**
 * Bio pages on AdminBolt PostgreSQL (Batch E1). Server-only.
 *
 * There is no RLS in front of PG, so every entry point carries its rule
 * explicitly: user reads/writes are scoped to the owner's id (a page that
 * is missing and a page that is someone else's get the same answer),
 * admin entry points re-check role/ban/suspension in PG profiles on top
 * of the caller's guard, and the public reads only ever return a
 * published, not-disabled page and its active links. Rows are built from
 * explicit column lists, snake_case as the clients already consumed
 * them; raw DB errors never reach a caller.
 */

const fail = (status: number, error: string, field?: string): { ok: false; status: number; error: string; field?: string } => ({ ok: false, status, error, field });

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function isBioUuid(value: string): boolean {
  return UUID_RE.test(value);
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&");
}

function pgErrorCode(err: unknown): string | undefined {
  const e = err as { code?: string; cause?: { code?: string } } | null;
  return e?.cause?.code ?? e?.code;
}

const pageColumns = {
  id: bioPages.id,
  user_id: bioPages.userId,
  slug: bioPages.slug,
  display_name: bioPages.displayName,
  bio: bioPages.bio,
  avatar_url: bioPages.avatarUrl,
  theme: bioPages.theme,
  is_published: bioPages.isPublished,
  view_count: bioPages.viewCount,
  disabled_reason: bioPages.disabledReason,
  created_at: bioPages.createdAt,
  updated_at: bioPages.updatedAt,
};
const linkColumns = {
  id: bioLinks.id,
  bio_id: bioLinks.bioId,
  title: bioLinks.title,
  url: bioLinks.url,
  position: bioLinks.position,
  is_active: bioLinks.isActive,
  click_count: bioLinks.clickCount,
  created_at: bioLinks.createdAt,
};

export interface BioPageRow {
  id: string; user_id: string; slug: string; display_name: string; bio: string | null;
  avatar_url: string | null; theme: string; is_published: boolean; view_count: number;
  disabled_reason: string | null; created_at: string; updated_at: string;
}
export interface BioLinkRow {
  id: string; bio_id: string; title: string; url: string; position: number;
  is_active: boolean; click_count: number; created_at: string;
}

function toPageRow(r: Omit<BioPageRow, "created_at" | "updated_at"> & { created_at: Date; updated_at: Date }): BioPageRow {
  return { ...r, created_at: r.created_at.toISOString(), updated_at: r.updated_at.toISOString() };
}
function toLinkRow(r: Omit<BioLinkRow, "created_at"> & { created_at: Date }): BioLinkRow {
  return { ...r, created_at: r.created_at.toISOString() };
}

export interface BioPageInput {
  slug?: string;
  display_name?: unknown;
  bio?: unknown;
  avatar_url?: unknown;
  theme?: unknown;
  is_published?: boolean;
}

async function ownedPage(userId: string, id: string) {
  if (!isBioUuid(id)) return null;
  const [row] = await getDb()
    .select({ id: bioPages.id, user_id: bioPages.userId, disabled_reason: bioPages.disabledReason })
    .from(bioPages)
    .where(and(eq(bioPages.id, id), eq(bioPages.userId, userId)))
    .limit(1);
  return row ?? null;
}

/** PG re-check for admin entry points: role from profiles, never the session claim alone. */
async function isPgAdmin(userId: string): Promise<boolean> {
  if (!isBioUuid(userId)) return false;
  const [row] = await getDb()
    .select({ role: profiles.role, isBanned: profiles.isBanned, isSuspended: profiles.isSuspended })
    .from(profiles)
    .where(eq(profiles.id, userId))
    .limit(1);
  return row?.role === "admin" && !row.isBanned && !row.isSuspended;
}

// ---------------------------------------------------------------- reads

/** The owner's bio pages for /dashboard/bio, newest first. */
export async function listBioPagesForUser(userId: string) {
  if (!isBioUuid(userId)) return [];
  return getDb()
    .select({
      id: bioPages.id,
      slug: bioPages.slug,
      display_name: bioPages.displayName,
      theme: bioPages.theme,
      is_published: bioPages.isPublished,
      view_count: bioPages.viewCount,
      disabled_reason: bioPages.disabledReason,
    })
    .from(bioPages)
    .where(eq(bioPages.userId, userId))
    .orderBy(desc(bioPages.createdAt));
}

/** One owned page plus its links for the editor, or null (missing = someone else's). */
export async function getOwnedBioPage(userId: string, id: string) {
  if (!isBioUuid(id) || !isBioUuid(userId)) return null;
  const db = getDb();
  const [page] = await db
    .select({
      id: bioPages.id,
      user_id: bioPages.userId,
      slug: bioPages.slug,
      display_name: bioPages.displayName,
      bio: bioPages.bio,
      avatar_url: bioPages.avatarUrl,
      theme: bioPages.theme,
      is_published: bioPages.isPublished,
      view_count: bioPages.viewCount,
      disabled_reason: bioPages.disabledReason,
    })
    .from(bioPages)
    .where(and(eq(bioPages.id, id), eq(bioPages.userId, userId)))
    .limit(1);
  if (!page) return null;
  const links = await db
    .select({ id: bioLinks.id, title: bioLinks.title, url: bioLinks.url, is_active: bioLinks.isActive, click_count: bioLinks.clickCount })
    .from(bioLinks)
    .where(eq(bioLinks.bioId, id))
    .orderBy(asc(bioLinks.position));
  return { page, links };
}

/** Public page by slug: published and not disabled only, active links only, no owner id. */
export async function getPublicBioPage(slug: string) {
  const db = getDb();
  const [page] = await db
    .select({
      id: bioPages.id,
      slug: bioPages.slug,
      display_name: bioPages.displayName,
      bio: bioPages.bio,
      avatar_url: bioPages.avatarUrl,
      theme: bioPages.theme,
      is_published: bioPages.isPublished,
      disabled_reason: bioPages.disabledReason,
    })
    .from(bioPages)
    .where(eq(bioPages.slug, slug))
    .limit(1);
  if (!page || !page.is_published || page.disabled_reason) return null;
  const links = await db
    .select({ id: bioLinks.id, title: bioLinks.title })
    .from(bioLinks)
    .where(and(eq(bioLinks.bioId, page.id), eq(bioLinks.isActive, true)))
    .orderBy(asc(bioLinks.position));
  return { page, links };
}

/** One active link of a published, not-disabled page, for the click-through route. */
export async function getPublicBioLink(slug: string, linkId: string) {
  if (!isBioUuid(linkId)) return null;
  const db = getDb();
  const [page] = await db
    .select({ id: bioPages.id, slug: bioPages.slug, is_published: bioPages.isPublished, disabled_reason: bioPages.disabledReason })
    .from(bioPages)
    .where(eq(bioPages.slug, slug))
    .limit(1);
  if (!page || !page.is_published || page.disabled_reason) return null;
  const [link] = await db
    .select({ id: bioLinks.id, url: bioLinks.url, is_active: bioLinks.isActive })
    .from(bioLinks)
    .where(and(eq(bioLinks.id, linkId), eq(bioLinks.bioId, page.id)))
    .limit(1);
  return link && link.is_active ? link : null;
}

/**
 * Atomic counters, the exact statements the old bump_bio_view /
 * bump_bio_link_click RPCs ran (SQL 034): one UPDATE, no read-modify-write,
 * so concurrent views/clicks cannot lose a count. Best-effort: a failed
 * count must never break the page or the redirect.
 */
export async function bumpBioView(bioId: string): Promise<void> {
  try {
    await getDb().update(bioPages).set({ viewCount: sql`${bioPages.viewCount} + 1` }).where(eq(bioPages.id, bioId));
  } catch {
    /* counting is best-effort */
  }
}

export async function bumpBioLinkClick(linkId: string): Promise<void> {
  try {
    await getDb().update(bioLinks).set({ clickCount: sql`${bioLinks.clickCount} + 1` }).where(eq(bioLinks.id, linkId));
  } catch {
    /* counting is best-effort */
  }
}

// ---------------------------------------------------------------- writes

export async function createBioPage(ctx: UserCtx, input: BioPageInput): Promise<ServiceResult<BioPageRow>> {
  const s = validateSlug(input.slug ?? "");
  if (!s.ok) return fail(400, s.message, "slug");
  const name = validateDisplayName(input.display_name);
  if (!name.ok) return fail(400, name.message, name.field);
  const blocklist = await getLinkBlocklist();
  if (blocklist.slugs.includes(s.slug)) return fail(400, "That page address is not allowed.", "slug");

  const db = getDb();
  if (!ctx.isAdmin) {
    const limits = await getLinkLimits();
    const [row] = await db.select({ n: count() }).from(bioPages).where(eq(bioPages.userId, ctx.userId));
    if ((row?.n ?? 0) >= limits.bio_max_pages) {
      return fail(403, `You can have up to ${limits.bio_max_pages} bio page${limits.bio_max_pages === 1 ? "" : "s"}.`);
    }
  }
  try {
    const [data] = await db
      .insert(bioPages)
      .values({ userId: ctx.userId, slug: s.slug, displayName: name.value })
      .returning(pageColumns);
    return { ok: true, data: toPageRow(data) };
  } catch (err) {
    if (pgErrorCode(err) === "23505") return fail(409, "That page address is already taken.", "slug");
    return fail(500, "Could not create the page. Please try again.");
  }
}

export async function updateBioPage(ctx: UserCtx, id: string, input: BioPageInput): Promise<ServiceResult<BioPageRow>> {
  const page = await ownedPage(ctx.userId, id);
  if (!page) return fail(404, "Page not found.");

  const patch: Partial<typeof bioPages.$inferInsert> = { updatedAt: new Date() };
  if (input.display_name !== undefined) {
    const v = validateDisplayName(input.display_name);
    if (!v.ok) return fail(400, v.message, v.field);
    patch.displayName = v.value;
  }
  if (input.bio !== undefined) patch.bio = cleanBioText(input.bio);
  if (input.theme !== undefined) {
    const v = validateTheme(input.theme);
    if (!v.ok) return fail(400, v.message, v.field);
    patch.theme = v.value;
  }
  if (input.avatar_url !== undefined) {
    const blocklist = await getLinkBlocklist();
    const v = validateAvatarUrl(input.avatar_url, { ownHosts: ownHosts(), blockedDomains: blocklist.domains });
    if (!v.ok) return fail(400, v.message, v.field);
    patch.avatarUrl = v.value;
  }
  if (typeof input.is_published === "boolean") patch.isPublished = input.is_published;

  try {
    const [data] = await getDb()
      .update(bioPages)
      .set(patch)
      .where(and(eq(bioPages.id, id), eq(bioPages.userId, ctx.userId)))
      .returning(pageColumns);
    if (!data) return fail(500, "Could not save changes. Please try again.");
    return { ok: true, data: toPageRow(data) };
  } catch {
    return fail(500, "Could not save changes. Please try again.");
  }
}

export async function deleteBioPage(ctx: UserCtx, id: string): Promise<ServiceResult<null>> {
  if (!isBioUuid(id)) return fail(404, "Page not found.");
  try {
    const data = await getDb()
      .delete(bioPages)
      .where(and(eq(bioPages.id, id), eq(bioPages.userId, ctx.userId)))
      .returning({ id: bioPages.id });
    if (data.length === 0) return fail(404, "Page not found.");
    return { ok: true, data: null };
  } catch {
    return fail(500, "Could not delete the page.");
  }
}

async function linkOpts() {
  const blocklist = await getLinkBlocklist();
  return { ownHosts: ownHosts(), blockedDomains: blocklist.domains };
}

export async function addBioLink(ctx: UserCtx, bioId: string, input: { title?: unknown; url?: unknown }): Promise<ServiceResult<BioLinkRow>> {
  if (!(await ownedPage(ctx.userId, bioId))) return fail(404, "Page not found.");
  const v = validateBioLink(input, await linkOpts());
  if (!v.ok) return fail(400, v.message, v.field);

  const db = getDb();
  const [last] = await db.select({ position: bioLinks.position }).from(bioLinks).where(eq(bioLinks.bioId, bioId)).orderBy(desc(bioLinks.position)).limit(1);
  const [counted] = await db.select({ n: count() }).from(bioLinks).where(eq(bioLinks.bioId, bioId));
  if (!ctx.isAdmin) {
    const limits = await getLinkLimits();
    if ((counted?.n ?? 0) >= limits.bio_max_links) return fail(403, `A bio page can have up to ${limits.bio_max_links} links.`);
  }
  try {
    const [data] = await db
      .insert(bioLinks)
      .values({ bioId, title: v.title, url: v.url, position: last ? last.position + 1 : 0 })
      .returning(linkColumns);
    return { ok: true, data: toLinkRow(data) };
  } catch {
    return fail(500, "Could not add the link.");
  }
}

export async function updateBioLink(
  ctx: UserCtx,
  bioId: string,
  linkId: string,
  input: { title?: unknown; url?: unknown; is_active?: boolean }
): Promise<ServiceResult<BioLinkRow>> {
  if (!(await ownedPage(ctx.userId, bioId))) return fail(404, "Page not found.");
  if (!isBioUuid(linkId)) return fail(404, "Link not found.");
  const db = getDb();
  const [current] = await db
    .select({ id: bioLinks.id, title: bioLinks.title, url: bioLinks.url })
    .from(bioLinks)
    .where(and(eq(bioLinks.id, linkId), eq(bioLinks.bioId, bioId)))
    .limit(1);
  if (!current) return fail(404, "Link not found.");

  const patch: Partial<typeof bioLinks.$inferInsert> = {};
  if (input.title !== undefined || input.url !== undefined) {
    const v = validateBioLink({ title: input.title ?? current.title, url: input.url ?? current.url }, await linkOpts());
    if (!v.ok) return fail(400, v.message, v.field);
    patch.title = v.title;
    patch.url = v.url;
  }
  if (typeof input.is_active === "boolean") patch.isActive = input.is_active;
  if (Object.keys(patch).length === 0) return fail(400, "Nothing to change.");

  try {
    const [data] = await db
      .update(bioLinks)
      .set(patch)
      .where(and(eq(bioLinks.id, linkId), eq(bioLinks.bioId, bioId)))
      .returning(linkColumns);
    if (!data) return fail(500, "Could not save the link.");
    return { ok: true, data: toLinkRow(data) };
  } catch {
    return fail(500, "Could not save the link.");
  }
}

export async function deleteBioLink(ctx: UserCtx, bioId: string, linkId: string): Promise<ServiceResult<null>> {
  if (!(await ownedPage(ctx.userId, bioId))) return fail(404, "Page not found.");
  if (!isBioUuid(linkId)) return fail(404, "Link not found.");
  try {
    const data = await getDb()
      .delete(bioLinks)
      .where(and(eq(bioLinks.id, linkId), eq(bioLinks.bioId, bioId)))
      .returning({ id: bioLinks.id });
    if (data.length === 0) return fail(404, "Link not found.");
    return { ok: true, data: null };
  } catch {
    return fail(500, "Could not delete the link.");
  }
}

/** `ids` must be exactly the page's current link ids, in the new order. One transaction. */
export async function reorderBioLinks(ctx: UserCtx, bioId: string, ids: string[]): Promise<ServiceResult<null>> {
  if (!(await ownedPage(ctx.userId, bioId))) return fail(404, "Page not found.");
  const db = getDb();
  const current = await db.select({ id: bioLinks.id }).from(bioLinks).where(eq(bioLinks.bioId, bioId));
  const have = new Set(current.map((r) => r.id));
  if (ids.length !== have.size || new Set(ids).size !== ids.length || !ids.every((i) => have.has(i))) {
    return fail(400, "The link list is out of date. Reload the page and try again.");
  }
  try {
    await db.transaction(async (tx) => {
      for (let i = 0; i < ids.length; i++) {
        await tx.update(bioLinks).set({ position: i }).where(and(eq(bioLinks.id, ids[i]), eq(bioLinks.bioId, bioId)));
      }
    });
    return { ok: true, data: null };
  } catch {
    return fail(500, "Could not save the new order.");
  }
}

// ---------------------------------------------------------------- admin

/** Admin list for /admin/bio, or null when the viewer is not a PG admin. */
export async function listBioPagesForAdmin(adminId: string, input: { q: string; page: number; pageSize: number }) {
  if (!(await isPgAdmin(adminId))) return null;
  const db = getDb();
  const conditions: SQL[] = [];
  if (input.q) {
    const pattern = `%${escapeLike(input.q)}%`;
    conditions.push(or(ilike(bioPages.slug, pattern), ilike(bioPages.displayName, pattern))!);
  }
  const where = conditions.length ? and(...conditions) : undefined;
  const [rows, [counted]] = await Promise.all([
    db
      .select({
        id: bioPages.id,
        user_id: bioPages.userId,
        slug: bioPages.slug,
        display_name: bioPages.displayName,
        bio: bioPages.bio,
        is_published: bioPages.isPublished,
        view_count: bioPages.viewCount,
        disabled_reason: bioPages.disabledReason,
        disabled_note: bioPages.disabledNote,
        created_at: bioPages.createdAt,
      })
      .from(bioPages)
      .where(where)
      .orderBy(desc(bioPages.createdAt))
      .limit(input.pageSize)
      .offset((input.page - 1) * input.pageSize),
    db.select({ n: count() }).from(bioPages).where(where),
  ]);

  const ids = rows.map((p) => p.id);
  const ownerIds = Array.from(new Set(rows.map((p) => p.user_id)));
  const [links, owners] = await Promise.all([
    ids.length
      ? db.select({ bio_id: bioLinks.bioId, click_count: bioLinks.clickCount }).from(bioLinks).where(inArray(bioLinks.bioId, ids))
      : Promise.resolve([] as { bio_id: string; click_count: number }[]),
    ownerIds.length
      ? db
          .select({ id: profiles.id, full_name: profiles.fullName, email: authUser.email })
          .from(profiles)
          .leftJoin(authUser, eq(authUser.id, profiles.id))
          .where(inArray(profiles.id, ownerIds))
      : Promise.resolve([] as { id: string; full_name: string | null; email: string | null }[]),
  ]);
  return { pages: rows, count: counted?.n ?? 0, links, owners };
}

/** Admin takedown / restore, with the optional owner flag and the audit log in one transaction. */
export async function adminSetBioDisabled(
  adminId: string,
  id: string,
  input: { action: "takedown" | "restore"; note: string | null; flagOwner: boolean }
): Promise<ServiceResult<null>> {
  if (!(await isPgAdmin(adminId))) return fail(403, "Forbidden");
  if (!isBioUuid(id)) return fail(404, "Page not found.");
  const db = getDb();
  const [page] = await db
    .select({ id: bioPages.id, user_id: bioPages.userId, slug: bioPages.slug, disabled_reason: bioPages.disabledReason })
    .from(bioPages)
    .where(eq(bioPages.id, id))
    .limit(1);
  if (!page) return fail(404, "Page not found.");
  if (input.action === "restore" && page.disabled_reason === "owner_banned") {
    return fail(409, "This page is off because its owner is banned or suspended. Unban the user instead.");
  }

  const now = new Date();
  try {
    await db.transaction(async (tx) => {
      await tx
        .update(bioPages)
        .set(
          input.action === "takedown"
            ? { disabledReason: "admin_takedown", disabledAt: now, disabledNote: input.note, updatedAt: now }
            : { disabledReason: null, disabledAt: null, disabledNote: null, updatedAt: now }
        )
        .where(eq(bioPages.id, id));
      if (input.action === "takedown" && input.flagOwner) {
        await tx
          .update(profiles)
          .set({ isFlagged: true, flagReason: input.note ?? "Bio page abuse", flaggedAt: now, flaggedBy: adminId })
          .where(eq(profiles.id, page.user_id));
      }
      await tx.insert(adminLogs).values({
        adminId,
        action: input.action === "takedown" ? "bio_takedown" : "bio_restore",
        targetTable: "bio_pages",
        targetId: id,
        metadata: { slug: page.slug, note: input.note, flag_owner: input.flagOwner },
      });
    });
    return { ok: true, data: null };
  } catch {
    return fail(500, "Could not update the page.");
  }
}
