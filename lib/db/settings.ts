import { inArray } from "drizzle-orm";
import { getDb } from "./client";
import { linkBlocklist, siteSettings } from "./schema";

/**
 * site_settings / link_blocklist reads on AdminBolt PG (migration
 * Batch 9B). Callers lazy-import this module only when a DB flag is on
 * (DB_READS for read paths, DB_WRITES for cron), so pg never loads
 * otherwise; flag off keeps the existing Supabase reads unchanged.
 * Return shapes mirror the Supabase rows ({ key, value } / { kind,
 * value }) so callers' merge/normalise logic is untouched.
 */

export async function getSiteSettingsPg(
  keys?: string[]
): Promise<{ key: string; value: unknown }[]> {
  const query = getDb()
    .select({ key: siteSettings.key, value: siteSettings.value })
    .from(siteSettings);
  return keys?.length ? query.where(inArray(siteSettings.key, keys)) : query;
}

export async function getLinkBlocklistPg(): Promise<{ kind: string; value: string }[]> {
  return getDb()
    .select({ kind: linkBlocklist.kind, value: linkBlocklist.value })
    .from(linkBlocklist)
    .limit(5000);
}
