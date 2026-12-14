import { inArray } from "drizzle-orm";
import { getDb } from "./client";
import { linkBlocklist, siteSettings } from "./schema";

/**
 * site_settings / link_blocklist reads on AdminBolt PostgreSQL.
 * Server-only (imports pg); callers that must stay pg-free at import
 * time lazy-import this module. Batch D: PostgreSQL is the only source
 * — there is no other-database branch or fallback here or in the flag
 * readers. Return shapes are the plain rows callers already merge
 * ({ key, value } / { kind, value }); signatures are unchanged, so
 * unconverted callers keep compiling. Pass explicit keys: with none,
 * every setting is returned, which is server-side only and must never
 * be handed to a public response as-is.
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
