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

/**
 * Batch 8: money writes (wallet ledger, orders/escrow, PPV unlock,
 * withdrawals, top-up credit, usage charges) on AdminBolt PG via Drizzle
 * transactions in lib/db/money/. Off (default) = existing Supabase RPC
 * paths, unchanged. Turn on only at cutover, when PG holds the live
 * profiles/orders/payments rows — enabling it while reads/auth still run
 * on Supabase would split money state across two databases.
 */
export function isDbWritesEnabled(): boolean {
  return process.env.DB_WRITES === "on" && Boolean(process.env.DATABASE_URL);
}
