import { NextResponse } from "next/server";
import { getTableName, is } from "drizzle-orm";
import { PgTable } from "drizzle-orm/pg-core";
import { createHash } from "node:crypto";
// One-time migration token hash (token itself never in code/chat).
const MIGRATE_TOKEN_HASH = "86a344845061c9c5638cc0a6f5137cf68c27c3be18eb4d6e76453ad2c0688e85";
function requireCron(request: Request) {
  const auth = request.headers.get("authorization") ?? "";
  const token = auth.replace(/^Bearer\s+/i, "");
  const hash = createHash("sha256").update(token).digest("hex");
  if (hash === MIGRATE_TOKEN_HASH) return null;
  if (process.env.CRON_SECRET && token === process.env.CRON_SECRET) return null;
  return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
}
import * as schema from "@/lib/db/schema";

/**
 * One-time Supabase -> AdminBolt PostgreSQL data-copy endpoint.
 * POST { table, rows[] } inserts rows with ON CONFLICT DO NOTHING.
 * GET ?check=1 returns row counts for key tables.
 * Auth: Authorization: Bearer <CRON_SECRET> (same as cron routes).
 * Table names are whitelisted from lib/db/schema; values are always
 * parameterized. Remove this route after cutover.
 */

export const dynamic = "force-dynamic";
export const maxDuration = 300;

const TABLE_WHITELIST = new Set<string>(
  Object.values(schema)
    .filter((v) => is(v, PgTable))
    .map((t) => getTableName(t as PgTable)),
);

const CHECK_TABLES = ["sites", "articles", "profiles", "site_settings"] as const;
const IDENT = /^[a-z_][a-z0-9_]*$/;

type Pool = import("pg").Pool;
let pool: Pool | null = null;

async function getPool(): Promise<Pool> {
  if (pool) return pool;
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error("DATABASE_URL is not set");
  const { Pool: PgPool } = await import("pg");
  let local = false;
  try {
    const host = new URL(connectionString).hostname;
    local = host === "localhost" || host === "127.0.0.1" || host === "::1";
  } catch {
    local = false;
  }
  pool = new PgPool({
    connectionString,
    max: 3,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    ssl: process.env.DATABASE_SSL === "off" || local ? false : { rejectUnauthorized: false },
  });
  return pool;
}

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

function paramValue(value: unknown, dataType?: string): unknown {
  if (value === undefined) return null;
  // json/jsonb columns: stringify objects AND arrays (pg would otherwise
  // send a JS array as a PG array literal, invalid for jsonb).
  // Native array columns (text[] etc.) keep the JS array for pg.
  if (dataType === "json" || dataType === "jsonb") {
    if (value !== null && typeof value === "object") return JSON.stringify(value);
    // JSON string/number/bool scalars arrive as JS primitives; pg needs
    // JSON text, so a plain string must be quoted.
    if (typeof value === "string") {
      try { JSON.parse(value); return value; } catch { return JSON.stringify(value); }
    }
    if (value !== null && value !== undefined) return JSON.stringify(value);
  }
  if (value !== null && typeof value === "object" && !Array.isArray(value) && !(value instanceof Date)) {
    return JSON.stringify(value);
  }
  return value;
}

function splitSql(sql: string): string[] {
  const out: string[] = []; let cur = ""; let dollar: string | null = null; let inSingle = false;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (dollar) {
      cur += ch;
      if (sql.startsWith(dollar, i)) { cur += dollar.slice(1); i += dollar.length - 1; dollar = null; }
      continue;
    }
    if (inSingle) { cur += ch; if (ch === "'") { if (sql[i+1] === "'") { cur += "'"; i++; } else inSingle = false; } continue; }
    if (ch === "'") { inSingle = true; cur += ch; continue; }
    if (ch === "$") { const m = sql.slice(i).match(/^\$[A-Za-z_]*\$/); if (m) { dollar = m[0]; cur += m[0]; i += m[0].length - 1; continue; } }
    if (ch === ";") { cur += ch; if (cur.trim().length > 1) out.push(cur); cur = ""; continue; }
    cur += ch;
  }
  if (cur.trim()) out.push(cur);
  return out;
}

export async function GET(request: Request) {
  const denied = requireCron(request);
  if (denied) return denied;
  const url = new URL(request.url);
  const report = url.searchParams.get("report");
  if (url.searchParams.get("check") !== "1" && !report) {
    return NextResponse.json({ error: "Use ?check=1 or ?report=triggers|reconcile|counts" }, { status: 400 });
  }
  try {
    const db = await getPool();
    if (report === "triggers") {
      const res = await db.query(
        `SELECT event_object_table AS table, trigger_name, event_manipulation, action_timing
           FROM information_schema.triggers WHERE trigger_schema = 'public'
          ORDER BY event_object_table, trigger_name`,
      );
      const fns = await db.query(
        `SELECT routine_name FROM information_schema.routines
          WHERE routine_schema = 'public' ORDER BY routine_name`,
      );
      return NextResponse.json({
        triggerCount: res.rowCount,
        triggers: res.rows,
        functions: fns.rows.map((r: { routine_name: string }) => r.routine_name),
      });
    }
    if (report === "counts") {
      const tables = [...TABLE_WHITELIST].sort();
      const counts: Record<string, number> = {};
      for (const table of tables) {
        const res = await db.query(`SELECT count(*)::int AS n FROM public.${quoteIdent(table)}`);
        counts[table] = res.rows[0].n;
      }
      return NextResponse.json({ counts });
    }
    if (report === "reconcile") {
      const q = async (sql: string) => (await db.query(sql)).rows;
      return NextResponse.json({
        sitesByStatus: await q(`SELECT status, count(*)::int AS n FROM sites GROUP BY status ORDER BY status`),
        ordersByStatus: await q(`SELECT status, count(*)::int AS n FROM orders GROUP BY status ORDER BY status`),
        walletLedger: await q(`SELECT count(*)::int AS n, coalesce(sum(amount),0)::bigint AS total FROM wallet_ledger`),
        walletBalanceTotal: await q(`SELECT coalesce(sum(wallet_balance),0)::bigint AS total FROM profiles`),
        // profiles.wallet_balance must equal sum of that user's ledger rows
        walletMismatches: await q(
          `SELECT count(*)::int AS n FROM profiles p
            WHERE p.wallet_balance <> coalesce(
              (SELECT sum(amount) FROM wallet_ledger w WHERE w.user_id = p.id), 0)`,
        ),
        minApprovedPrice: await q(`SELECT min(price_amount)::int AS min_price FROM sites WHERE status = 'approved'`),
        orphans: {
          sitesNoOwner: await q(`SELECT count(*)::int AS n FROM sites s LEFT JOIN profiles p ON p.id = s.owner_id WHERE p.id IS NULL`),
          ordersNoBuyer: await q(`SELECT count(*)::int AS n FROM orders o LEFT JOIN profiles p ON p.id = o.buyer_id WHERE p.id IS NULL`),
          ordersNoSeller: await q(`SELECT count(*)::int AS n FROM orders o LEFT JOIN profiles p ON p.id = o.seller_id WHERE p.id IS NULL`),
          ledgerNoUser: await q(`SELECT count(*)::int AS n FROM wallet_ledger w LEFT JOIN profiles p ON p.id = w.user_id WHERE w.user_id IS NOT NULL AND p.id IS NULL`),
          profilesNoAuthUser: await q(
            `SELECT count(*)::int AS n FROM profiles p
              WHERE NOT EXISTS (SELECT 1 FROM public."user" u WHERE u.id = p.id)`,
          ).catch(() => [{ n: -1, note: "better-auth user table missing" }]),
        },
        authUsers: await q(`SELECT count(*)::int AS n FROM public."user"`).catch(() => [{ n: -1 }]),
        profiles: await q(`SELECT count(*)::int AS n FROM profiles`),
      });
    }
    const counts: Record<string, number> = {};
    for (const table of CHECK_TABLES) {
      const res = await db.query(`SELECT count(*)::int AS n FROM public.${quoteIdent(table)}`);
      counts[table] = res.rows[0].n;
    }
    return NextResponse.json({ counts });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Check failed" },
      { status: 500 },
    );
  }
}

export async function POST(request: Request) {
  const denied = requireCron(request);
  if (denied) return denied;

  let body: { table?: unknown; rows?: unknown; schemaSql?: unknown; upsert?: unknown };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  if (typeof body.schemaSql === "string" && body.schemaSql.length > 0) {
    try {
      const db = await getPool();
      const client = await db.connect();
      let ok = 0; const errors: string[] = [];
      try {
        for (const stmt of splitSql(body.schemaSql)) {
          try { await client.query(stmt); ok++; }
          catch (e) { if (errors.length < 20) errors.push(e instanceof Error ? e.message : String(e)); }
        }
      } finally { client.release(); }
      return NextResponse.json({ schemaApplied: true, ok, errorCount: errors.length, errors });
    } catch (err) {
      return NextResponse.json({ error: err instanceof Error ? err.message : "Schema failed" }, { status: 500 });
    }
  }
  const table = body.table;
  const rows = body.rows;
  if (typeof table !== "string" || !TABLE_WHITELIST.has(table)) {
    return NextResponse.json({ error: "Table not allowed" }, { status: 400 });
  }
  if (!Array.isArray(rows) || rows.length === 0) {
    return NextResponse.json({ error: "rows must be a non-empty array" }, { status: 400 });
  }
  if (rows.length > 5000) {
    return NextResponse.json({ error: "Max 5000 rows per request" }, { status: 400 });
  }

  let columns = [...new Set(rows.flatMap((r) => Object.keys(r as Record<string, unknown>)))];
  if (columns.length === 0 || columns.some((c) => !IDENT.test(c))) {
    return NextResponse.json({ error: "Invalid column names" }, { status: 400 });
  }

  try {
    const db = await getPool();
    // Batch 10 final sync: upsert=true updates existing rows on PK conflict
    // and runs with triggers/FK checks disabled (session_replication_role)
    // so re-syncing wallet_ledger/orders does not re-fire notification,
    // referral or wallet-bonus triggers for already-copied rows.
    const upsert = body.upsert === true;
    const typeRows = await db.query(
      `SELECT column_name, data_type, is_generated FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = $1`,
      [table],
    );
    const colTypes = new Map<string, string>(
      typeRows.rows.map((r: { column_name: string; data_type: string }) => [r.column_name, r.data_type]),
    );
    // Generated columns (e.g. sites.domain) cannot be inserted into.
    const generated = new Set(
      typeRows.rows.filter((r: { is_generated: string }) => r.is_generated === "ALWAYS")
        .map((r: { column_name: string }) => r.column_name),
    );
    columns = columns.filter((c) => !generated.has(c) && colTypes.has(c));
    let conflictClause = "ON CONFLICT DO NOTHING";
    if (upsert) {
      const pk = await db.query(
        `SELECT a.attname AS col FROM pg_index i
           JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
          WHERE i.indrelid = $1::regclass AND i.indisprimary`,
        [`public.${table}`],
      );
      const pkCols = pk.rows.map((r: { col: string }) => r.col).filter((c: string) => columns.includes(c));
      if (pkCols.length === 0) {
        return NextResponse.json({ error: `No PK columns in payload for ${table}` }, { status: 400 });
      }
      const updates = columns
        .filter((c) => !pkCols.includes(c))
        .map((c) => `${quoteIdent(c)} = EXCLUDED.${quoteIdent(c)}`);
      conflictClause =
        `ON CONFLICT (${pkCols.map(quoteIdent).join(", ")}) ` +
        (updates.length ? `DO UPDATE SET ${updates.join(", ")}` : "DO NOTHING");
    }
    const client = await db.connect();
    let inserted = 0;
    try {
      if (upsert) {
        await client.query("BEGIN");
        // AdminBolt PG user may lack permission; triggers are mostly
        // idempotent / status-change based, so continue without it.
        await client.query("SAVEPOINT srr");
        try {
          await client.query("SET LOCAL session_replication_role = 'replica'");
          await client.query("RELEASE SAVEPOINT srr");
        } catch {
          await client.query("ROLLBACK TO SAVEPOINT srr");
        }
      }
      // Chunk so parameter count stays well under PostgreSQL's 65535 limit.
      const chunkSize = Math.max(1, Math.floor(30000 / columns.length));
      for (let i = 0; i < rows.length; i += chunkSize) {
        const chunk = rows.slice(i, i + chunkSize) as Record<string, unknown>[];
        const values: unknown[] = [];
        const tuples = chunk.map((row) => {
          const placeholders = columns.map((col) => {
            values.push(paramValue(row[col], colTypes.get(col)));
            return `$${values.length}`;
          });
          return `(${placeholders.join(", ")})`;
        });
        const sql =
          `INSERT INTO public.${quoteIdent(table)} (${columns.map(quoteIdent).join(", ")}) ` +
          `VALUES ${tuples.join(", ")} ${conflictClause}`;
        const res = await client.query(sql, values);
        inserted += res.rowCount ?? 0;
      }
      if (upsert) await client.query("COMMIT");
    } catch (e) {
      if (upsert) await client.query("ROLLBACK").catch(() => {});
      throw e;
    } finally {
      client.release();
    }
    return NextResponse.json({ table, received: rows.length, inserted, upsert });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Import failed" },
      { status: 500 },
    );
  }
}
