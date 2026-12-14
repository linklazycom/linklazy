import { and, count, eq, sql } from "drizzle-orm";
import { getDb } from "@/lib/db/client";
import { shortLinks, shortLinkSecrets } from "@/lib/db/schema";
import { isUuid, linkColumns, mapLinkRow, pgErrorCode } from "@/lib/links/db";
import { checkRateLimit } from "@/lib/rate-limit";
import { validateSlug, generateSlug } from "@/lib/links/slug";
import { validateDestinationUrl } from "@/lib/links/url";
import { cleanText, cleanTags, parseExpiry, TITLE_MAX, FOLDER_MAX } from "@/lib/links/fields";
import { effectiveCaps } from "@/lib/links/limits";
import { hashLinkPassword, PASSWORD_MIN, PASSWORD_MAX } from "@/lib/links/password";
import { getLinkBlocklist, getLinkLimits, ownHosts } from "@/lib/links/server";
import type { ImportRow } from "@/lib/links/csv";
import { resolveOwnedProjectId } from "@/lib/projects/service";

/** Create / update / import logic for short links. Batch E1: AdminBolt
 * PostgreSQL only, AFTER the caller proved who the user is; every query
 * is scoped to that user, link + password secret commit together, and
 * the per-user cap is re-counted under an advisory lock in the insert
 * transaction so parallel creates cannot both take the last slot. */


export interface LinkInput {
  destination_url?: string;
  slug?: string | null;
  title?: string | null;
  folder?: string | null;
  tags?: unknown;
  expires_at?: string | null;
  max_clicks?: number | null;
  password?: string | null;
  is_active?: boolean;
  clear_password?: boolean;
  /** Batch 12: optional link to one of the owner's projects (null clears it; undefined leaves it alone). */
  project_id?: string | null;
}

export interface UserCtx {
  userId: string;
  isAdmin: boolean;
  createdAt: string | null;
}

export type ServiceResult<T> =
  | { ok: true; data: T }
  | { ok: false; status: number; error: string; field?: string };

const fail = (status: number, error: string, field?: string): { ok: false; status: number; error: string; field?: string } => ({
  ok: false,
  status,
  error,
  field,
});

interface Cleaned {
  destination_url: string;
  title: string | null;
  folder: string | null;
  tags: string[];
  expires_at: string | null;
  max_clicks: number | null;
}

async function cleanShared(input: LinkInput, partial: boolean): Promise<{ ok: true; patch: Partial<Cleaned> } | ReturnType<typeof fail>> {
  const patch: Partial<Cleaned> = {};
  if (!partial || input.destination_url !== undefined) {
    const blocklist = await getLinkBlocklist();
    const v = validateDestinationUrl(input.destination_url ?? "", { ownHosts: ownHosts(), blockedDomains: blocklist.domains });
    if (!v.ok) return fail(400, v.message, "destination_url");
    patch.destination_url = v.url;
  }
  if (!partial || input.title !== undefined) patch.title = cleanText(input.title, TITLE_MAX);
  if (!partial || input.folder !== undefined) patch.folder = cleanText(input.folder, FOLDER_MAX);
  if (!partial || input.tags !== undefined) patch.tags = cleanTags(input.tags);
  if (!partial || input.expires_at !== undefined) {
    const e = parseExpiry(input.expires_at);
    if (e === "invalid") return fail(400, "Enter a valid expiry date.", "expires_at");
    if (e === "past") return fail(400, "The expiry date must be in the future.", "expires_at");
    patch.expires_at = e;
  }
  if (!partial || input.max_clicks !== undefined) {
    const m = input.max_clicks ?? null;
    if (m !== null && (!Number.isInteger(m) || m < 1 || m > 1_000_000_000)) return fail(400, "Click limit must be a whole number of 1 or more.", "max_clicks");
    patch.max_clicks = m;
  }
  return { ok: true, patch };
}

function checkPassword(pw: string | null | undefined): ReturnType<typeof fail> | null {
  if (pw === undefined || pw === null || pw === "") return null;
  if (pw.length < PASSWORD_MIN) return fail(400, `Password must be at least ${PASSWORD_MIN} characters.`, "password");
  if (pw.length > PASSWORD_MAX) return fail(400, `Password must be at most ${PASSWORD_MAX} characters.`, "password");
  return null;
}

export async function createShortLink(
  ctx: UserCtx,
  input: LinkInput,
  opts: { skipRateLimit?: boolean } = {}
): Promise<ServiceResult<Record<string, unknown>>> {
  const cleaned = await cleanShared(input, false);
  if (!cleaned.ok) return cleaned;
  const pwErr = checkPassword(input.password);
  if (pwErr) return pwErr;
  let projectPatch: { project_id?: string | null } = {};
  if (input.project_id !== undefined) {
    const p = await resolveOwnedProjectId(ctx.userId, input.project_id);
    if (!p.ok) return fail(p.status, p.error, p.field);
    projectPatch = { project_id: p.value };
  }

  const blocklist = await getLinkBlocklist();
  let customSlug: string | null = null;
  if (input.slug && input.slug.trim()) {
    const s = validateSlug(input.slug);
    if (!s.ok) return fail(400, s.message, "slug");
    if (blocklist.slugs.includes(s.slug)) return fail(400, "That slug is not allowed.", "slug");
    customSlug = s.slug;
  }

  let quota: { max: number; error: string } | null = null;
  if (!ctx.isAdmin) {
    const limits = await getLinkLimits();
    const caps = effectiveCaps(limits, ctx.createdAt);
    const [existing] = await getDb().select({ value: count() }).from(shortLinks).where(eq(shortLinks.userId, ctx.userId));
    quota = {
      max: caps.maxLinks,
      error: caps.isNewAccount
        ? `New accounts can create up to ${caps.maxLinks} links for now. Delete a link or try again later.`
        : `You've reached your limit of ${caps.maxLinks} links.`,
    };
    if ((existing?.value ?? 0) >= caps.maxLinks) return fail(403, quota.error);
    if (!opts.skipRateLimit) {
      const { allowed } = await checkRateLimit("link_create", ctx.userId, { max: caps.perHour, windowMinutes: 60 });
      if (!allowed) return fail(429, "You're creating links too fast. Please try again in a while.");
    }
  }

  const password = input.password ? input.password : null;
  const passwordHash = password ? hashLinkPassword(password) : null;
  const base = {
    userId: ctx.userId,
    destinationUrl: cleaned.patch.destination_url!,
    title: cleaned.patch.title ?? null,
    folder: cleaned.patch.folder ?? null,
    tags: cleaned.patch.tags ?? [],
    expiresAt: cleaned.patch.expires_at ? new Date(cleaned.patch.expires_at) : null,
    maxClicks: cleaned.patch.max_clicks ?? null,
    ...(projectPatch.project_id !== undefined ? { projectId: projectPatch.project_id } : {}),
    hasPassword: !!password,
    isActive: input.is_active ?? true,
  };

  for (let attempt = 0; attempt < 6; attempt++) {
    const slug = customSlug ?? generateSlug(attempt < 3 ? 7 : 8);
    if (!customSlug && blocklist.slugs.includes(slug)) continue;
    try {
      const row = await getDb().transaction(async (tx) => {
        if (quota) {
          await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`short-links:${ctx.userId}`}))`);
          const [current] = await tx.select({ value: count() }).from(shortLinks).where(eq(shortLinks.userId, ctx.userId));
          if ((current?.value ?? 0) >= quota.max) return null;
        }
        const [inserted] = await tx.insert(shortLinks).values({ ...base, slug }).returning(linkColumns);
        if (passwordHash) await tx.insert(shortLinkSecrets).values({ linkId: inserted.id, passwordHash });
        return inserted;
      });
      if (!row) return fail(403, quota!.error);
      return { ok: true, data: mapLinkRow(row) };
    } catch (err) {
      if (pgErrorCode(err) === "23505") {
        if (customSlug) return fail(409, "That slug is already taken.", "slug");
        continue; // random collision, try another
      }
      return fail(500, "Could not create the link. Please try again.");
    }
  }
  return fail(500, "Could not generate a free slug. Please try again.");
}

export async function updateShortLink(
  ctx: UserCtx,
  id: string,
  input: LinkInput
): Promise<ServiceResult<Record<string, unknown>>> {
  if (!isUuid(id)) return fail(404, "Link not found.");
  const [existing] = await getDb()
    .select({ id: shortLinks.id, userId: shortLinks.userId })
    .from(shortLinks)
    .where(eq(shortLinks.id, id))
    .limit(1);
  // Same answer for "missing" and "someone else's" so ids can't be probed.
  if (!existing || existing.userId !== ctx.userId) return fail(404, "Link not found.");

  const cleaned = await cleanShared(input, true);
  if (!cleaned.ok) return cleaned;
  const pwErr = checkPassword(input.password);
  if (pwErr) return pwErr;

  const patch: Partial<typeof shortLinks.$inferInsert> = { updatedAt: new Date() };
  if (cleaned.patch.destination_url !== undefined) patch.destinationUrl = cleaned.patch.destination_url;
  if (cleaned.patch.title !== undefined) patch.title = cleaned.patch.title;
  if (cleaned.patch.folder !== undefined) patch.folder = cleaned.patch.folder;
  if (cleaned.patch.tags !== undefined) patch.tags = cleaned.patch.tags;
  if (cleaned.patch.expires_at !== undefined) patch.expiresAt = cleaned.patch.expires_at ? new Date(cleaned.patch.expires_at) : null;
  if (cleaned.patch.max_clicks !== undefined) patch.maxClicks = cleaned.patch.max_clicks;
  if (input.project_id !== undefined) {
    const p = await resolveOwnedProjectId(ctx.userId, input.project_id);
    if (!p.ok) return fail(p.status, p.error, p.field);
    patch.projectId = p.value;
  }
  if (typeof input.is_active === "boolean") patch.isActive = input.is_active;

  const newPassword = input.password ? input.password : null;
  const passwordHash = newPassword ? hashLinkPassword(newPassword) : null;
  if (newPassword) patch.hasPassword = true;
  else if (input.clear_password) patch.hasPassword = false;

  try {
    const row = await getDb().transaction(async (tx) => {
      // Ownership re-checked with the row locked; the secret changes in
      // the same transaction, so has_password can never disagree with it.
      const [locked] = await tx
        .select({ userId: shortLinks.userId })
        .from(shortLinks)
        .where(eq(shortLinks.id, id))
        .for("update");
      if (!locked || locked.userId !== ctx.userId) return null;
      const [updated] = await tx
        .update(shortLinks)
        .set(patch)
        .where(and(eq(shortLinks.id, id), eq(shortLinks.userId, ctx.userId)))
        .returning(linkColumns);
      if (passwordHash) {
        await tx
          .insert(shortLinkSecrets)
          .values({ linkId: id, passwordHash })
          .onConflictDoUpdate({ target: shortLinkSecrets.linkId, set: { passwordHash, updatedAt: new Date() } });
      } else if (input.clear_password) {
        await tx.delete(shortLinkSecrets).where(eq(shortLinkSecrets.linkId, id));
      }
      return updated;
    });
    if (!row) return fail(404, "Link not found.");
    return { ok: true, data: mapLinkRow(row) };
  } catch {
    return fail(500, "Could not save changes. Please try again.");
  }
}

export async function deleteShortLink(ctx: UserCtx, id: string): Promise<ServiceResult<null>> {
  if (!isUuid(id)) return fail(404, "Link not found.");
  try {
    const rows = await getDb()
      .delete(shortLinks)
      .where(and(eq(shortLinks.id, id), eq(shortLinks.userId, ctx.userId)))
      .returning({ id: shortLinks.id });
    if (rows.length === 0) return fail(404, "Link not found.");
    return { ok: true, data: null };
  } catch {
    return fail(500, "Could not delete the link.");
  }
}

export interface ImportResult {
  line: number;
  ok: boolean;
  slug?: string;
  error?: string;
}

export async function importShortLinks(ctx: UserCtx, rows: ImportRow[]): Promise<ImportResult[]> {
  const results: ImportResult[] = [];
  for (const r of rows) {
    if (r.max_clicks === "invalid") {
      results.push({ line: r.line, ok: false, error: "Invalid click limit." });
      continue;
    }
    const res = await createShortLink(
      ctx,
      {
        destination_url: r.destination_url,
        slug: r.slug,
        title: r.title,
        folder: r.folder,
        tags: r.tags,
        expires_at: r.expires_at,
        max_clicks: r.max_clicks,
      },
      { skipRateLimit: true }
    );
    if (res.ok) results.push({ line: r.line, ok: true, slug: String(res.data.slug) });
    else {
      results.push({ line: r.line, ok: false, error: res.error });
      // Out of quota: no point trying the remaining rows.
      if (res.status === 403) {
        for (const rest of rows.slice(results.length)) results.push({ line: rest.line, ok: false, error: res.error });
        break;
      }
    }
  }
  return results;
}
