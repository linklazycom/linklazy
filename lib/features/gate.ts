import { normalizeFlag } from "@/lib/flag-value";
import { TOOL_FLAG_KEYS } from "@/lib/features/registry";

/**
 * Reads the tool switches for the request gate in proxy middleware, kept in
 * memory for 15 seconds so a busy site does not query the settings on every
 * request. That means a switch change reaches every visitor within about
 * 15 seconds. If the settings cannot be read, everything stays ON (fail
 * open, as before — these are tool switches, not signup or auth).
 *
 * Batch D: AdminBolt PostgreSQL, lazy-imported inside the call so the
 * proxy bundle loads no pg at import time, and only on a cache miss for a
 * tool path. The read is given the same 2.5s budget the old REST fetch
 * had; a failure is cached for the same 15s window so a database outage
 * does not add that wait to every tool request.
 */
const TTL_MS = 15_000;
let cache: { at: number; flags: Record<string, boolean> } | null = null;

export function clearToolFlagCache() {
  cache = null;
}

/** Reader seam is for tests only; production callers pass nothing and get PG. */
export async function getToolFlags(
  readSettings?: (keys: string[]) => Promise<{ key: string; value: unknown }[]>
): Promise<Record<string, boolean>> {
  if (cache && Date.now() - cache.at < TTL_MS) return cache.flags;
  try {
    const read = readSettings ?? (await import("@/lib/db/settings")).getSiteSettingsPg;
    const rows = await Promise.race([
      read(TOOL_FLAG_KEYS),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timeout")), 2500)),
    ]);
    const flags: Record<string, boolean> = {};
    for (const k of TOOL_FLAG_KEYS) flags[k] = true;
    for (const r of rows) if (TOOL_FLAG_KEYS.includes(r.key)) flags[r.key] = normalizeFlag(r.value, true);
    cache = { at: Date.now(), flags };
    return flags;
  } catch {
    const flags = cache?.flags ?? {};
    cache = { at: Date.now(), flags };
    return flags;
  }
}
