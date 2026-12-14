import { normalizeFlag } from "@/lib/flag-value";

/**
 * Feature flags / kill switches live in the `site_settings` table
 * (key -> "on" | "off"), so admins flip them from the admin panel and no
 * new table is needed. Defaults are "on": a feature with no provider
 * configured shows its "setup" state instead of failing.
 *
 * Batch D: AdminBolt PostgreSQL only, lazy-imported so this module stays
 * pg-free at import time for its many page/cron callers. Signatures are
 * unchanged. One exception to default-on: signup_open fails CLOSED — a
 * missing row, an unreadable value or a database error can never open
 * signup through this reader.
 */
export const EXTERNAL_APIS_FLAG = "external_apis_enabled";

export const FEATURE_FLAGS = [
  { key: "feature_ai_content", label: "AI Content Studio" },
  { key: "feature_opportunity_finder", label: "Opportunity Finder" },
  { key: "feature_backlink_monitor", label: "Backlink Monitor" },
  { key: "feature_link_management", label: "Link Management" },
] as const;

export type FeatureFlagKey = (typeof FEATURE_FLAGS)[number]["key"];

const defaultFor = (key: string): boolean => key !== "signup_open";

/** Reads several flags in one query. Missing rows keep their default. */
export async function getFlags(keys: string[]): Promise<Record<string, boolean>> {
  const out: Record<string, boolean> = {};
  for (const k of keys) out[k] = defaultFor(k);
  if (keys.length === 0) return out;
  try {
    const { getSiteSettingsPg } = await import("@/lib/db/settings");
    for (const row of await getSiteSettingsPg(keys)) {
      if (row.key in out) out[row.key] = normalizeFlag(row.value, defaultFor(row.key));
    }
  } catch {
    // If settings can't be read we keep the defaults rather than break pages.
  }
  return out;
}

/** True only when the global external-API switch AND this feature's switch are on. */
export async function isFeatureEnabled(featureKey: string): Promise<boolean> {
  const flags = await getFlags([EXTERNAL_APIS_FLAG, featureKey]);
  return flags[EXTERNAL_APIS_FLAG] && flags[featureKey];
}
