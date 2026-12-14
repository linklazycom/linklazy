import { and, asc, count, eq, inArray } from "drizzle-orm";
import { getDb } from "@/lib/db/client";
import { opportunities, opportunityRuns, projectKeywords, projects } from "@/lib/db/schema";
import { PROJECT_PAUSED_MESSAGE, isProjectSuspended } from "@/lib/projects/suspension";
import { AiUnavailableError, searchWeb } from "@/lib/api-providers";
import { buildQueries, projectTerms } from "@/lib/opportunities/queries";
import { collectCandidates, excludedDomains, planWrites, type QueryResult } from "@/lib/opportunities/plan";
import { MAX_PER_PROJECT, RESULTS_PER_QUERY, type OppType } from "@/lib/opportunities/rules";

/** The feature switch name used for the kill switch and the usage log. */
export const OPPORTUNITY_FEATURE = "feature_opportunity_finder";
/** A saved search answer is reused for this long, so the same phrase does not spend the free quota twice. */
export const SEARCH_CACHE_TTL_MS = 7 * 24 * 60 * 60_000;
/** After this long no new search is started (the answers so far are still saved). */
const RUN_DEADLINE_MS = 40_000;

export class OpportunityError extends Error {
  status: number;
  /** true when the failure happened before any search result was obtained, i.e. nothing was delivered */
  nothingDelivered: boolean;
  unavailable: boolean;
  constructor(message: string, status: number, opts: { nothingDelivered?: boolean; unavailable?: boolean } = {}) {
    super(message);
    this.name = "OpportunityError";
    this.status = status;
    this.nothingDelivered = opts.nothingDelivered ?? true;
    this.unavailable = opts.unavailable ?? false;
  }
}

export interface RunSummary {
  queries: number;
  queriesAnswered: number;
  fromCache: number;
  hits: number;
  added: number;
  updated: number;
  unchanged: number;
  skippedForCapacity: number;
  providerNames: string[];
}

async function recordRun(userId: string, projectId: string | null, types: OppType[], s: Partial<RunSummary>, ok: boolean, error: string | null) {
  try {
    await getDb().insert(opportunityRuns).values({
      userId,
      projectId,
      types,
      queries: s.queries ?? 0,
      hits: s.hits ?? 0,
      added: s.added ?? 0,
      updated: s.updated ?? 0,
      fromCache: s.fromCache ?? 0,
      ok,
      // Only our own safe messages reach here (never a raw provider/DB
      // error, which could carry a key or a request URL).
      error: error ? error.slice(0, 300) : null,
    });
  } catch {
    // History must never break the feature.
  }
}

/**
 * One "Find opportunities" run for a project the user owns. Searches with the admin-managed search providers (official
 * APIs only), scores the results, and stores new pages / better-scoring replacements. Throws OpportunityError with a
 * message that is safe to show; `nothingDelivered` tells the caller to refund a charge.
 * Batch E4b: AdminBolt PG. The project must be the caller's own on every
 * query (no RLS), and the save is one transaction with the project row
 * locked FOR UPDATE — capacity and the existing-domain set are re-read
 * under that lock, so two runs for one project cannot both fill the last
 * slots or fight the (project_id, domain, opp_type) unique index.
 * Provider access stays in lib/api-providers (searchWeb); no key is read
 * or returned here, and usage charging stays with the caller.
 */
export async function runOpportunitySearch(userId: string, projectId: string, types: OppType[]): Promise<RunSummary> {
  const db = getDb();

  const [project] = await db
    .select({ id: projects.id, domain: projects.domain, niche: projects.niche, competitors: projects.competitors })
    .from(projects)
    .where(and(eq(projects.id, projectId), eq(projects.userId, userId)))
    .limit(1);
  if (!project) throw new OpportunityError("Project not found.", 404);
  if (await isProjectSuspended(projectId)) throw new OpportunityError(PROJECT_PAUSED_MESSAGE, 403);

  const kw = await db
    .select({ keyword: projectKeywords.keyword })
    .from(projectKeywords)
    .where(eq(projectKeywords.projectId, projectId))
    .orderBy(asc(projectKeywords.createdAt))
    .limit(10);
  const keywords = kw.map((k) => k.keyword);
  const niche = project.niche ?? null;
  const planned = buildQueries(types, { niche, keywords });
  if (planned.length === 0) throw new OpportunityError("Add a niche or at least one keyword to this project first. The finder needs them to know what to look for.", 400);

  const [storedRow] = await db
    .select({ n: count() })
    .from(opportunities)
    .where(and(eq(opportunities.projectId, projectId), eq(opportunities.userId, userId)));
  if (Number(storedRow?.n ?? 0) >= MAX_PER_PROJECT) {
    throw new OpportunityError(`This project already has ${MAX_PER_PROJECT} opportunities. Delete or ignore some to find more.`, 409);
  }

  const started = Date.now();
  const results: QueryResult[] = [];
  let fromCache = 0;
  let lastError: AiUnavailableError | null = null;
  const providerNames = new Set<string>();
  for (const q of planned) {
    if (results.length > 0 && Date.now() - started > RUN_DEADLINE_MS) break;
    try {
      const r = await searchWeb({ query: q.query, feature: OPPORTUNITY_FEATURE, userId, maxResults: RESULTS_PER_QUERY, cacheTtlMs: SEARCH_CACHE_TTL_MS });
      if (r.fromCache) fromCache++;
      providerNames.add(r.providerName);
      results.push({ type: q.type, query: q.query, provider: r.providerName, hits: r.hits });
    } catch (err) {
      if (!(err instanceof AiUnavailableError)) throw err;
      lastError = err;
      // Switched off or not set up: stop at once. A temporary failure: try the remaining phrases.
      if (err.code === "disabled" || err.code === "not_configured") break;
    }
  }

  if (results.length === 0) {
    const msg = lastError?.message ?? "Web search is temporarily unavailable. Please try again.";
    await recordRun(userId, projectId, types, { queries: planned.length }, false, msg);
    throw new OpportunityError(msg, 503, { unavailable: true });
  }

  const exclude = excludedDomains(project.domain, (project.competitors ?? []).map(String));
  const { candidates, seen } = collectCandidates(results, { terms: projectTerms({ niche, keywords }), exclude });

  const row = (c: (typeof candidates)[number]) => ({
    oppType: c.type,
    url: c.url,
    domain: c.domain,
    title: c.title,
    snippet: c.snippet,
    query: c.query,
    provider: c.provider,
    score: c.score,
    confidence: c.confidence,
    breakdown: c.breakdown,
    publishedAt: c.publishedAt && Number.isFinite(new Date(c.publishedAt).getTime()) ? new Date(c.publishedAt) : null,
  });

  let saved: { added: number; updated: number; unchanged: number; skippedForCapacity: number };
  try {
    saved = await db.transaction(async (tx) => {
      // Lock the caller's own project: a concurrent run for the same
      // project waits, then re-reads capacity/existing rows below.
      const [locked] = await tx
        .select({ id: projects.id })
        .from(projects)
        .where(and(eq(projects.id, projectId), eq(projects.userId, userId)))
        .for("update");
      if (!locked) throw new OpportunityError("Project not found.", 404);
      const [countRow] = await tx
        .select({ n: count() })
        .from(opportunities)
        .where(and(eq(opportunities.projectId, projectId), eq(opportunities.userId, userId)));
      const stored = Number(countRow?.n ?? 0);

      let existing: { id: string; domain: string; type: string; score: number }[] = [];
      if (candidates.length > 0) {
        const data = await tx
          .select({ id: opportunities.id, domain: opportunities.domain, oppType: opportunities.oppType, score: opportunities.score })
          .from(opportunities)
          .where(
            and(
              eq(opportunities.projectId, projectId),
              eq(opportunities.userId, userId),
              inArray(opportunities.domain, [...new Set(candidates.map((c) => c.domain))])
            )
          );
        existing = data.map((r) => ({ id: r.id, domain: r.domain, type: r.oppType, score: Number(r.score) }));
      }
      const plan = planWrites(candidates, existing, MAX_PER_PROJECT - stored);

      let added = 0;
      if (plan.inserts.length > 0) {
        const inserted = await tx
          .insert(opportunities)
          .values(plan.inserts.map((c) => ({ userId, projectId, ...row(c) })))
          .onConflictDoNothing({ target: [opportunities.projectId, opportunities.domain, opportunities.oppType] })
          .returning({ id: opportunities.id });
        added = inserted.length;
      }
      let updated = 0;
      const now = new Date();
      for (const u of plan.updates) {
        const changed = await tx
          .update(opportunities)
          .set({ ...row(u.cand), updatedAt: now })
          .where(and(eq(opportunities.id, u.id), eq(opportunities.userId, userId), eq(opportunities.projectId, projectId)))
          .returning({ id: opportunities.id });
        if (changed.length > 0) updated++;
      }
      return { added, updated, unchanged: plan.unchanged, skippedForCapacity: plan.skippedForCapacity };
    });
  } catch (err) {
    if (err instanceof OpportunityError) throw err;
    await recordRun(userId, projectId, types, { queries: planned.length }, false, "save failed");
    throw new OpportunityError("The search worked but the results could not be saved. Please try again.", 500);
  }

  const summary: RunSummary = {
    queries: planned.length,
    queriesAnswered: results.length,
    fromCache,
    hits: seen,
    added: saved.added,
    updated: saved.updated,
    unchanged: saved.unchanged,
    skippedForCapacity: saved.skippedForCapacity,
    providerNames: [...providerNames],
  };
  await recordRun(userId, projectId, types, summary, true, null);
  return summary;
}
