import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import * as schema from "./schema";

/**
 * AdminBolt PostgreSQL client (migration Batch 1 foundation).
 *
 * Lazy singleton: importing this module never opens a connection, so the
 * existing Supabase-backed app keeps working until cutover. The pool is
 * created on first getDb() call from DATABASE_URL, e.g.
 *   postgresql://linklazy_user:<password>@localhost:5432/linklazy_db
 * SSL is off for localhost (AdminBolt local socket/loopback) and on
 * (rejectUnauthorized: false) for remote hosts unless DATABASE_SSL=off.
 */

let pool: Pool | null = null;
let db: NodePgDatabase<typeof schema> | null = null;

function isLocalHost(connectionString: string): boolean {
  try {
    const host = new URL(connectionString).hostname;
    return host === "localhost" || host === "127.0.0.1" || host === "::1";
  } catch {
    return false;
  }
}

export function getPool(): Pool {
  if (pool) return pool;
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error("DATABASE_URL is not set (see docs/migration-env.md)");
  }
  const sslOff =
    process.env.DATABASE_SSL === "off" || isLocalHost(connectionString);
  pool = new Pool({
    connectionString,
    // AdminBolt account cap is 1 core / 2 GB RAM — keep the pool small.
    max: Number(process.env.DATABASE_POOL_MAX ?? 5),
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    ssl: sslOff ? false : { rejectUnauthorized: false },
  });
  return pool;
}

export function getDb(): NodePgDatabase<typeof schema> {
  if (!db) db = drizzle(getPool(), { schema });
  return db;
}

export { schema };
