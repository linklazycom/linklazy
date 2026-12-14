import { getSiteSettingsPg } from "@/lib/db/settings";

/** Reads the platform's BDT-per-USD exchange rate from AdminBolt PG
 * site_settings (same source as /api/currency, used to convert BDT-stored
 * amounts — orders, wallet — into USD wherever a rule or display is
 * defined in USD, e.g. commission tiers). The argument is a legacy client
 * kept only so callers in other batches keep compiling; it is ignored.
 * A missing/unreadable setting keeps the old 125 fallback. */
export async function getBdtPerUsd(_legacyClient?: unknown): Promise<number> {
  try {
    const [row] = await getSiteSettingsPg(["bdt_per_usd"]);
    const rate = Number(row?.value ?? 125);
    return Number.isFinite(rate) && rate > 0 ? rate : 125;
  } catch {
    return 125;
  }
}
