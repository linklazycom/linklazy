/**
 * Migration feature flags. This module must stay pg-free (no imports at
 * all) so server pages can check a flag without pulling the pg driver
 * into the bundle; the actual DB code is lazy-imported only when a flag
 * is on (see lib/listing-counts.ts).
 */
export function isDbReadsEnabled(): boolean {
  return process.env.DB_READS === "on" && Boolean(process.env.DATABASE_URL);
}

/**
 * Batch 5: better-auth email/password login + password reset UI.
 * Off (default) = existing Supabase login flow, unchanged. Turn on only
 * at auth cutover, once auth users exist in AdminBolt PG.
 */
export function isAuthPgEnabled(): boolean {
  return process.env.AUTH_PG === "on" && Boolean(process.env.DATABASE_URL);
}
