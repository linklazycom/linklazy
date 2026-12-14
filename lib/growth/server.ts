import { createHash } from "node:crypto";
import { and, count, eq, gte, sql } from "drizzle-orm";
import { getDb } from "@/lib/db/client";
import { rateLimitEvents, searchCache } from "@/lib/db/schema";
import { getSiteSettingsPg } from "@/lib/db/settings";
import { normalizeFlag } from "@/lib/flag-value";
import { decideToolAccess, type ToolAccess } from "@/lib/growth/rules";

/**
 * Server helpers shared by the public tools (Batch 18; Batch B moved the
 * flag, rate-limit and cache reads/writes to AdminBolt PostgreSQL).
 * Every public tool goes through gateToolRequest: the switch first, then
 * the visitor's own limits, and only then (if the work really costs us
 * something) the whole-site ceiling.
 *
 * The flag and rate-limit helpers below are PostgreSQL versions of
 * lib/feature-flags.ts and lib/rate-limit.ts, which belong to later
 * batches and still hold legacy paths; when those batches land, this
 * module should go back to importing the shared helpers. Semantics are
 * unchanged: missing flags default on, a flag read failure keeps the
 * defaults, and the limiter counts events in the window before recording
 * an allowed one.
 */
export interface ToolGate {
  /** The visitor's IP, as far as the proxy tells us. */
  ip: string;
}

/** Must match EXTERNAL_APIS_FLAG in lib/feature-flags.ts. */
const EXTERNAL_APIS_FLAG = "external_apis_enabled";

async function isToolFeatureEnabled(featureKey: string): Promise<boolean> {
  const flags: Record<string, boolean> = { [EXTERNAL_APIS_FLAG]: true, [featureKey]: true };
  try {
    for (const row of await getSiteSettingsPg([EXTERNAL_APIS_FLAG, featureKey])) {
      flags[row.key] = normalizeFlag(row.value, true);
    }
  } catch {
    // If settings can't be read we keep the defaults rather than break tools.
  }
  return flags[EXTERNAL_APIS_FLAG] && flags[featureKey];
}

/** Same extraction as lib/rate-limit.ts getRequestIp(). */
function requestIp(request: Request): string {
  const forwarded = request.headers.get("x-forwarded-for");
  if (forwarded) return forwarded.split(",")[0].trim() || "unknown";
  return request.headers.get("x-real-ip") ?? "unknown";
}

async function checkRateLimitPg(
  bucket: string,
  identifier: string,
  opts: { max: number; windowMinutes: number },
): Promise<{ allowed: boolean }> {
  const since = new Date(Date.now() - opts.windowMinutes * 60 * 1000);
  return getDb().transaction(async (tx) => {
    // Serialize one bucket+identifier so parallel requests cannot all
    // pass the count check before any of them records its event.
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`${bucket}:${identifier}`}, 0))`,
    );
    const [row] = await tx
      .select({ n: count() })
      .from(rateLimitEvents)
      .where(
        and(
          eq(rateLimitEvents.bucket, bucket),
          eq(rateLimitEvents.identifier, identifier),
          gte(rateLimitEvents.createdAt, since),
        ),
      );
    if (Number(row?.n ?? 0) >= opts.max) return { allowed: false };
    await tx.insert(rateLimitEvents).values({ bucket, identifier });
    return { allowed: true };
  });
}

export async function gateToolRequest(
  request: Request,
  opts: { flag: string; bucket: string; perIpHour: number; perIpDay?: number }
): Promise<{ ok: true; gate: ToolGate } | { ok: false; response: ToolAccess & { ok: false } }> {
  const enabled = await isToolFeatureEnabled(opts.flag);
  const base = { enabled, ipHourOk: true, ipDayOk: true, globalOk: true };
  const first = decideToolAccess(base);
  if (!first.ok) return { ok: false, response: first };

  const ip = requestIp(request);
  const hour = await checkRateLimitPg(`${opts.bucket}_hour`, ip, { max: opts.perIpHour, windowMinutes: 60 });
  const afterHour = decideToolAccess({ ...base, ipHourOk: hour.allowed });
  if (!afterHour.ok) return { ok: false, response: afterHour };

  if (opts.perIpDay !== undefined) {
    const day = await checkRateLimitPg(`${opts.bucket}_day`, ip, { max: opts.perIpDay, windowMinutes: 1440 });
    const afterDay = decideToolAccess({ ...base, ipDayOk: day.allowed });
    if (!afterDay.ok) return { ok: false, response: afterDay };
  }
  return { ok: true, gate: { ip } };
}

/** The whole-site ceiling for work that costs us something (an Ahrefs call, an outbound page fetch). */
export async function checkGlobalCeiling(bucket: string, max: number): Promise<ToolAccess> {
  const r = await checkRateLimitPg(`${bucket}_global`, "all", { max, windowMinutes: 1440 });
  return decideToolAccess({ enabled: true, ipHourOk: true, ipDayOk: true, globalOk: r.allowed });
}

const DAY_MS = 24 * 60 * 60 * 1000;
const cacheKey = (name: string, value: string) => createHash("sha256").update(`${name}|v1|${value.toLowerCase()}`).digest("hex");

/** A saved answer younger than `ttlMs`, or null. Uses the shared search_cache table (server-only). */
export async function readToolCache<T>(name: string, value: string, ttlMs: number = DAY_MS): Promise<T | null> {
  try {
    const [row] = await getDb()
      .select({ results: searchCache.results, createdAt: searchCache.createdAt })
      .from(searchCache)
      .where(eq(searchCache.cacheKey, cacheKey(name, value)))
      .limit(1);
    if (row && Date.now() - row.createdAt.getTime() < ttlMs) return row.results as T;
  } catch {
    // a cache miss is always safe
  }
  return null;
}

export async function writeToolCache(name: string, value: string, results: unknown, provider: string): Promise<void> {
  try {
    await getDb()
      .insert(searchCache)
      .values({ cacheKey: cacheKey(name, value), results, provider, createdAt: new Date() })
      .onConflictDoUpdate({
        target: searchCache.cacheKey,
        set: { results, provider, createdAt: new Date() },
      });
  } catch {
    // never break the tool because the cache could not be saved
  }
}
