import { resolveUsagePricing, USAGE_SETTING_KEYS, DEFAULT_PRICING, type UsagePricing } from "@/lib/usage/pricing";

let cache: { at: number; value: UsagePricing } | null = null;
const TTL_MS = 20_000;

/**
 * Current pricing from AdminBolt PostgreSQL site_settings (short
 * in-memory cache; Batch E4a). On any error returns the safe default:
 * nothing is charged. The pg driver is lazy-imported so the pure
 * pricing/charge tests stay database-free.
 */
export async function getUsagePricing(): Promise<UsagePricing> {
  if (cache && Date.now() - cache.at < TTL_MS) return cache.value;
  try {
    const { getSiteSettingsPg } = await import("@/lib/db/settings");
    const value = resolveUsagePricing(await getSiteSettingsPg([...USAGE_SETTING_KEYS]));
    cache = { at: Date.now(), value };
    return value;
  } catch {
    return DEFAULT_PRICING;
  }
}

/** Called after an admin changes pricing so THIS instance sees it immediately (others within ~20 s). */
export function clearUsagePricingCache() {
  cache = null;
}
