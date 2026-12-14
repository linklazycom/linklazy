import { and, eq, isNotNull } from "drizzle-orm";
import { getDb } from "@/lib/db/client";
import { customDomains } from "@/lib/db/schema";

/**
 * Hot-path lookup: "which user owns this ACTIVE, ownership-verified
 * custom domain?" (Batch 11,
 * AdminBolt PG in Batch E1).
 *
 * Read-only on purpose. Provisioning is disabled (lib/domains/availability.ts),
 * so no new row can become active, but an already-active row still resolves
 * if its hostname is ever routed to this app by hand — the caller
 * (app/d/[host]) already requires the real Host header to match, and only
 * redirects are served there. Cached in memory for a short time so a busy
 * domain costs one query per ~30 s per instance; an admin disabling a
 * domain takes effect within that window (and immediately on the instance
 * that handled the change, via clearDomainCache()).
 */
export interface ActiveDomain {
  id: string;
  user_id: string;
  hostname: string;
  root_redirect_url: string | null;
}

const HIT_TTL_MS = 30_000;
const MISS_TTL_MS = 10_000;
const MAX_ENTRIES = 500;
const cache = new Map<string, { value: ActiveDomain | null; at: number }>();

export function clearDomainCache() {
  cache.clear();
}

export async function getActiveDomain(hostname: string): Promise<ActiveDomain | null> {
  const key = hostname.toLowerCase();
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < (hit.value ? HIT_TTL_MS : MISS_TTL_MS)) return hit.value;

  let value: ActiveDomain | null;
  try {
    const [row] = await getDb()
      .select({
        id: customDomains.id,
        user_id: customDomains.userId,
        hostname: customDomains.hostname,
        root_redirect_url: customDomains.rootRedirectUrl,
      })
      .from(customDomains)
      // Batch F: status alone is not enough — a row flipped to "active"
      // without a recorded TXT ownership check must never serve traffic.
      .where(and(eq(customDomains.hostname, key), eq(customDomains.status, "active"), isNotNull(customDomains.verifiedAt)))
      .limit(1);
    value = row ?? null;
  } catch {
    return hit?.value ?? null; // on a DB hiccup keep serving the last known answer
  }

  if (cache.size >= MAX_ENTRIES) cache.clear();
  cache.set(key, { value, at: Date.now() });
  return value;
}
