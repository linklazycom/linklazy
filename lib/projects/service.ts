import { and, asc, count, eq, inArray, sql } from "drizzle-orm";
import { getDb } from "@/lib/db/client";
import { projectKeywords, projects } from "@/lib/db/schema";
import { getLinkLimits, ownHosts } from "@/lib/links/server";
import type { ServiceResult, UserCtx } from "@/lib/links/service";
import {
  cleanCompetitors,
  cleanDescription,
  cleanKeywords,
  cleanNotes,
  diffKeywords,
  normalizeProjectUrl,
  validateCountry,
  validateLanguage,
  validateNiche,
  validateProjectName,
} from "@/lib/projects/rules";

/**
 * Create / update / delete for buyer projects (Batch 12).
 * Batch E2: AdminBolt PostgreSQL, AFTER the caller proved who the user
 * is. There is no RLS in front of these queries, so every read/write
 * of an existing project is scoped by user_id explicitly ("missing"
 * and "someone else's" answer the same). Project + keywords are one
 * transaction, and the per-user cap is counted under an advisory lock
 * so parallel creates cannot both pass it. Raw DB errors never reach
 * the caller; only the expected unique-domain conflict is mapped.
 */
export const PROJECT_COLUMNS = "id, user_id, name, canonical_url, domain, description, niche, country, language, competitors, notes, created_at, updated_at";

/** Admins are not limited by the per-user settings, but keep a sane ceiling. */
const ADMIN_KEYWORD_CAP = 500;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const fail = (status: number, error: string, field?: string): { ok: false; status: number; error: string; field?: string } => ({ ok: false, status, error, field });

export interface ProjectInput {
  name?: unknown;
  url?: unknown;
  description?: unknown;
  niche?: unknown;
  country?: unknown;
  language?: unknown;
  keywords?: unknown;
  competitors?: unknown;
  notes?: unknown;
}

type Db = ReturnType<typeof getDb>;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type Executor = Db | Tx;

const projectFields = {
  id: projects.id,
  userId: projects.userId,
  name: projects.name,
  canonicalUrl: projects.canonicalUrl,
  domain: projects.domain,
  description: projects.description,
  niche: projects.niche,
  country: projects.country,
  language: projects.language,
  competitors: projects.competitors,
  notes: projects.notes,
  createdAt: projects.createdAt,
  updatedAt: projects.updatedAt,
};
type ProjectFields = { [K in keyof typeof projectFields]: K extends "createdAt" | "updatedAt" ? Date : K extends "competitors" ? string[] : K extends "id" | "userId" | "name" | "canonicalUrl" | "domain" ? string : string | null };

/** Snake_case row exactly as the API always returned it (ISO dates). */
function toProjectRow(r: ProjectFields): Record<string, unknown> & { id: string; domain: string } {
  return {
    id: r.id,
    user_id: r.userId,
    name: r.name,
    canonical_url: r.canonicalUrl,
    domain: r.domain,
    description: r.description,
    niche: r.niche,
    country: r.country,
    language: r.language,
    competitors: r.competitors,
    notes: r.notes,
    created_at: r.createdAt.toISOString(),
    updated_at: r.updatedAt.toISOString(),
  };
}

function pgCode(err: unknown): string | undefined {
  const e = err as { code?: string; cause?: { code?: string } } | null;
  return e?.cause?.code ?? e?.code;
}

async function keywordCap(ctx: UserCtx): Promise<number> {
  if (ctx.isAdmin) return ADMIN_KEYWORD_CAP;
  return (await getLinkLimits()).project_max_keywords;
}

async function loadKeywords(db: Executor, projectId: string): Promise<{ id: string; keyword: string }[]> {
  return db
    .select({ id: projectKeywords.id, keyword: projectKeywords.keyword })
    .from(projectKeywords)
    .where(eq(projectKeywords.projectId, projectId))
    .orderBy(asc(projectKeywords.createdAt))
    .limit(1000);
}

export async function createProject(ctx: UserCtx, input: ProjectInput): Promise<ServiceResult<Record<string, unknown>>> {
  if (!UUID_RE.test(ctx.userId)) return fail(401, "Not authenticated");
  const name = validateProjectName(input.name);
  if (!name.ok) return fail(400, name.message, name.field);
  const url = normalizeProjectUrl(input.url, ownHosts());
  if (!url.ok) return fail(400, url.message, url.field);
  const niche = validateNiche(input.niche);
  if (!niche.ok) return fail(400, niche.message, niche.field);
  const country = validateCountry(input.country);
  if (!country.ok) return fail(400, country.message, country.field);
  const language = validateLanguage(input.language);
  if (!language.ok) return fail(400, language.message, language.field);
  const keywords = cleanKeywords(input.keywords ?? [], await keywordCap(ctx));
  if (!keywords.ok) return fail(400, keywords.message, keywords.field);
  const competitors = cleanCompetitors(input.competitors ?? [], { ownDomain: url.value.domain, ownHosts: ownHosts() });
  if (!competitors.ok) return fail(400, competitors.message, competitors.field);

  const limits = ctx.isAdmin ? null : await getLinkLimits();
  if (limits && limits.project_max_per_user === 0) return fail(403, "Projects are not available right now.");

  try {
    const outcome = await getDb().transaction(async (tx) => {
      if (limits) {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`projects:${ctx.userId}`}, 0))`);
        const [{ value }] = await tx.select({ value: count() }).from(projects).where(eq(projects.userId, ctx.userId));
        if (value >= limits.project_max_per_user) {
          return { ok: false as const, error: fail(403, `You can have up to ${limits.project_max_per_user} project${limits.project_max_per_user === 1 ? "" : "s"}. Delete one to add another.`) };
        }
      }
      const [row] = await tx
        .insert(projects)
        .values({
          userId: ctx.userId,
          name: name.value,
          canonicalUrl: url.value.canonicalUrl,
          domain: url.value.domain,
          description: cleanDescription(input.description),
          niche: niche.value,
          country: country.value,
          language: language.value,
          competitors: competitors.domains,
          notes: cleanNotes(input.notes),
        })
        .returning(projectFields);
      // All-or-nothing: a keyword failure rolls the project back too.
      if (keywords.keywords.length > 0) {
        await tx.insert(projectKeywords).values(keywords.keywords.map((keyword) => ({ projectId: row.id, keyword })));
      }
      return { ok: true as const, project: toProjectRow(row) };
    });
    if (!outcome.ok) return outcome.error;
    return { ok: true, data: { ...outcome.project, keywords: keywords.keywords } };
  } catch (err) {
    if (pgCode(err) === "23505") return fail(409, `You already have a project for ${url.value.domain}.`, "url");
    return fail(500, "Could not create the project. Please try again.");
  }
}

export async function updateProject(ctx: UserCtx, id: string, input: ProjectInput): Promise<ServiceResult<Record<string, unknown>>> {
  if (!UUID_RE.test(ctx.userId) || !UUID_RE.test(id)) return fail(404, "Project not found.");
  const [existing] = await getDb()
    .select({ id: projects.id, domain: projects.domain })
    .from(projects)
    .where(and(eq(projects.id, id), eq(projects.userId, ctx.userId)))
    .limit(1);
  // Same answer for "missing" and "someone else's" so ids can't be probed.
  if (!existing) return fail(404, "Project not found.");

  // Validate everything first; write only when all of it is fine.
  const patch: Partial<typeof projects.$inferInsert> = {};
  let domain = existing.domain;
  if (input.name !== undefined) {
    const v = validateProjectName(input.name);
    if (!v.ok) return fail(400, v.message, v.field);
    patch.name = v.value;
  }
  if (input.url !== undefined) {
    const v = normalizeProjectUrl(input.url, ownHosts());
    if (!v.ok) return fail(400, v.message, v.field);
    patch.canonicalUrl = v.value.canonicalUrl;
    patch.domain = v.value.domain;
    domain = v.value.domain;
  }
  if (input.description !== undefined) patch.description = cleanDescription(input.description);
  if (input.notes !== undefined) patch.notes = cleanNotes(input.notes);
  if (input.niche !== undefined) {
    const v = validateNiche(input.niche);
    if (!v.ok) return fail(400, v.message, v.field);
    patch.niche = v.value;
  }
  if (input.country !== undefined) {
    const v = validateCountry(input.country);
    if (!v.ok) return fail(400, v.message, v.field);
    patch.country = v.value;
  }
  if (input.language !== undefined) {
    const v = validateLanguage(input.language);
    if (!v.ok) return fail(400, v.message, v.field);
    patch.language = v.value;
  }
  if (input.competitors !== undefined) {
    const v = cleanCompetitors(input.competitors, { ownDomain: domain, ownHosts: ownHosts() });
    if (!v.ok) return fail(400, v.message, v.field);
    patch.competitors = v.domains;
  }
  let wantedKeywords: string[] | null = null;
  if (input.keywords !== undefined) {
    const v = cleanKeywords(input.keywords, await keywordCap(ctx));
    if (!v.ok) return fail(400, v.message, v.field);
    wantedKeywords = v.keywords;
  }

  try {
    const outcome = await getDb().transaction(async (tx) => {
      // Re-check ownership under the row lock, then project + keywords
      // commit or roll back together.
      const [locked] = await tx
        .select({ id: projects.id })
        .from(projects)
        .where(and(eq(projects.id, id), eq(projects.userId, ctx.userId)))
        .limit(1)
        .for("update");
      if (!locked) return null;
      const [row] = await tx
        .update(projects)
        .set({ ...patch, updatedAt: new Date() })
        .where(and(eq(projects.id, id), eq(projects.userId, ctx.userId)))
        .returning(projectFields);
      if (wantedKeywords) {
        const { toInsert, toDeleteIds } = diffKeywords(await loadKeywords(tx, id), wantedKeywords);
        if (toInsert.length > 0) {
          await tx.insert(projectKeywords).values(toInsert.map((keyword) => ({ projectId: id, keyword })));
        }
        if (toDeleteIds.length > 0) {
          await tx.delete(projectKeywords).where(and(eq(projectKeywords.projectId, id), inArray(projectKeywords.id, toDeleteIds)));
        }
      }
      return { project: toProjectRow(row), keywords: (await loadKeywords(tx, id)).map((k) => k.keyword) };
    });
    if (!outcome) return fail(404, "Project not found.");
    return { ok: true, data: { ...outcome.project, keywords: outcome.keywords } };
  } catch (err) {
    if (pgCode(err) === "23505") return fail(409, `You already have a project for ${domain}.`, "url");
    return fail(500, "Could not save changes. Please try again.");
  }
}

export async function deleteProject(ctx: UserCtx, id: string): Promise<ServiceResult<null>> {
  if (!UUID_RE.test(ctx.userId) || !UUID_RE.test(id)) return fail(404, "Project not found.");
  // Paused projects stay until an admin restores them, so a pause cannot
  // be dodged by deleting and re-creating. The pause is read only on the
  // owned row, so another user's paused project still answers 404.
  try {
    const outcome = await getDb().transaction(async (tx) => {
      const [row] = await tx
        .select({ id: projects.id, suspendedAt: projects.suspendedAt })
        .from(projects)
        .where(and(eq(projects.id, id), eq(projects.userId, ctx.userId)))
        .limit(1)
        .for("update");
      if (!row) return "missing" as const;
      if (row.suspendedAt) return "paused" as const;
      await tx.delete(projects).where(and(eq(projects.id, id), eq(projects.userId, ctx.userId)));
      return "deleted" as const;
    });
    if (outcome === "missing") return fail(404, "Project not found.");
    if (outcome === "paused") return fail(403, "This project is paused, so it cannot be deleted right now. Please contact support.");
    return { ok: true, data: null };
  } catch {
    return fail(500, "Could not delete the project.");
  }
}

/**
 * For short links: null/undefined project means "no project". A project id must belong to the same user.
 * Returns the id to store (or null), or a ready-made error.
 */
export async function resolveOwnedProjectId(
  userId: string,
  projectId: string | null | undefined
): Promise<{ ok: true; value: string | null } | { ok: false; status: number; error: string; field: string }> {
  if (projectId === null || projectId === undefined || projectId === "") return { ok: true, value: null };
  if (!UUID_RE.test(projectId) || !UUID_RE.test(userId)) {
    return { ok: false, status: 400, error: "Choose one of your projects.", field: "project_id" };
  }
  const [row] = await getDb()
    .select({ id: projects.id })
    .from(projects)
    .where(and(eq(projects.id, projectId), eq(projects.userId, userId)))
    .limit(1);
  if (!row) return { ok: false, status: 400, error: "Choose one of your projects.", field: "project_id" };
  return { ok: true, value: projectId };
}
