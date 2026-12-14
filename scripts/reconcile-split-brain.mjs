#!/usr/bin/env node
/**
 * Split-brain reconciliation: Supabase (source, legacy) vs AdminBolt
 * PostgreSQL (target, authoritative). See docs/split-brain-reconciliation.md
 * for the full plan, table inventory, merge rules and sign-off checklist.
 *
 * SAFETY MODEL — read before running anything:
 *  - Default is a READ-ONLY diff. Both connections run inside
 *    `BEGIN TRANSACTION READ ONLY`; the source is read-only in every mode.
 *  - Writes need ALL of: --apply --execute --tables=<explicit allowlist>
 *    --since=<cutover ISO time> --backup-file=<fresh target dump>
 *    --freeze-confirmed --confirm=RECONCILE-NON-MONEY
 *    `--apply` without `--execute` only prints the plan (dry run).
 *  - Money tables (incl. profiles, because it carries wallet_balance),
 *    auth/credential tables, settings and ephemeral tables are refused by
 *    apply mode unconditionally. There is no flag to override this.
 *    Balances are never auto-merged; money deltas are a manual decision.
 *  - Apply only (a) inserts source-only rows created at/after --since into
 *    a hard-coded list of low-risk content tables, in FK-safe order, and
 *    (b) updates `articles`/`sites` rows where the source `updated_at` is
 *    strictly newer. Those two have a real set_updated_at trigger; most
 *    other tables do not, so their updated_at is not evidence of anything.
 *  - Nothing is ever deleted, on either side. A source-only row older than
 *    --since is skipped: with no tombstones it is indistinguishable from
 *    a row deliberately deleted in PostgreSQL.
 *  - Output contains ids, counts, timestamps and aggregate money totals
 *    only — never row contents, emails, hashes of secrets, or connection
 *    strings. Database errors are reported as SQLSTATE codes, because
 *    pg error details can embed key values.
 *
 * Environment (names only; values live in the panel / a chmod-600 file):
 *  RECONCILE_SUPABASE_DATABASE_URL  legacy Supabase, session pooler or direct
 *  RECONCILE_PG_DATABASE_URL        AdminBolt PostgreSQL (falls back to
 *                                   DATABASE_URL, the app's own variable)
 *  RECONCILE_SSL_REJECT_UNAUTHORIZED=false   only if a remote cert cannot
 *                                   be verified; default is to verify
 *
 * Usage:
 *  node scripts/reconcile-split-brain.mjs --since=2026-12-13T00:00:00Z
 *  node scripts/reconcile-split-brain.mjs --json --max-ids=50
 *  node scripts/reconcile-split-brain.mjs --apply --tables=articles,silos \
 *       --since=<cutover>                      # dry-run plan, no writes
 *  node scripts/reconcile-split-brain.mjs --apply --execute \
 *       --tables=articles,silos --since=<cutover> \
 *       --backup-file=/private/backups/linklazy-YYYY-MM-DD.dump \
 *       --freeze-confirmed --confirm=RECONCILE-NON-MONEY
 *
 * Exit codes: 0 = nothing actionable, 2 = actionable differences found
 * (source-only/differing non-ephemeral rows, money total drift, unknown
 * tables), 1 = error or refused request. Target-only rows alone do not
 * fail the run: post-cutover PostgreSQL writes are expected. A committed
 * --execute returns 0; re-run the diff to judge what remains.
 *
 * Requires the `pg` package (already an app dependency) and Node 22.
 * Run it where both databases are reachable — see the plan doc; the
 * AdminBolt database is localhost-only, so this is not a laptop script
 * unless both sides are restored dumps.
 */

import { stat } from "node:fs/promises";
import pg from "pg";

// ---------------------------------------------------------------------------
// Table registry — 78 public tables from lib/db/schema.ts plus the 4
// better-auth tables from lib/auth/schema.ts. Anything found in either
// database that is not listed here is reported as unknown and never applied.
// ---------------------------------------------------------------------------

const GROUPS = {
  // Manual only. profiles is here, not in auth, because wallet_balance,
  // plan and quota columns live on it. disputes and the press-release
  // order tables move or record money (escrow, supplier cost).
  money: [
    "profiles", "wallet_ledger", "credits_ledger", "orders", "payments",
    "site_unlocks", "withdrawal_requests", "coupons", "coupon_redemptions",
    "usage_charges", "wallet_bonuses", "referral_credits", "subscriptions",
    "disputes", "press_release_orders", "press_release_order_items",
    "press_release_fulfillment",
  ],
  // PostgreSQL wins. user/session/account/verification exist only in
  // PostgreSQL (Supabase kept identity in its auth schema, which this
  // script never reads). The rest hold credential hashes or encrypted
  // provider keys: copying a row back could resurrect a revoked key.
  auth: [
    "user", "session", "account", "verification",
    "api_keys", "api_providers", "outreach_connection", "short_link_secrets",
  ],
  content: [
    "sites", "site_link_slots", "site_verifications", "site_metrics_history",
    "articles", "silos", "case_studies", "testimonials", "reviews",
    "inquiries", "inquiry_messages", "messages", "exchange_matches",
    "watchlists", "saved_searches", "buyer_site_scans", "contact_messages",
    "support_tickets", "support_ticket_messages", "notifications",
  ],
  subsystems: [
    "short_links", "link_blocklist", "link_reports", "bio_pages", "bio_links",
    "projects", "project_keywords", "backlinks", "backlink_checks",
    "content_documents", "opportunities", "opportunity_runs",
    "outreach_campaigns", "outreach_contacts", "outreach_events",
    "outreach_imports", "outreach_sends", "outreach_suppressions",
    "outreach_tickets", "outreach_ticket_messages", "custom_domains",
    "email_campaigns",
  ],
  // Manual only: site_settings/admin_settings can carry signup and payment
  // switches, pricing_plans/press_release_products carry prices. A stale
  // source row must never silently reopen signup or reprice a plan.
  settings: [
    "admin_settings", "site_settings", "pricing_plans",
    "press_release_products", "ad_slots",
  ],
  // Counts only, never merged. Identity-keyed logs (api_usage_log,
  // link_clicks, task_logs) have independent sequences on each side, so
  // equal ids do not mean equal rows. Importing queued `tasks` could
  // re-run side effects; page_views/rate limits/cache have no value.
  ephemeral: [
    "tasks", "task_logs", "cron_runs", "rate_limit_events", "search_cache",
    "page_views", "link_clicks", "link_click_rollups", "api_usage_log",
    "admin_logs",
  ],
};

const GROUP_OF = new Map(
  Object.entries(GROUPS).flatMap(([group, tables]) =>
    tables.map((table) => [table, group]),
  ),
);

// Tables with a BEFORE UPDATE set_updated_at trigger (docs/migration-
// triggers.md: 8 via set_updated_at, pricing_plans via its own function).
// Everywhere else updated_at is only an insert-time default unless app code
// happened to set it, so "newer" proves nothing there.
const TRUSTED_UPDATED_AT = new Set([
  "articles", "exchange_matches", "orders", "payments", "pricing_plans",
  "profiles", "site_settings", "sites", "subscriptions",
]);

// The only tables apply mode may insert source-only rows into, listed in
// FK-safe order (parents first; profiles/orders are never inserted, so a
// row whose profile or order exists only in Supabase fails its FK and the
// whole transaction rolls back — that is deliberate, see the plan doc).
// Deliberately absent, beyond money/auth/settings/ephemeral:
//   notifications        triggers recreate them; importing duplicates them
//   exchange_matches     points at orders; insert trigger notifies
//   site_verifications   carries a verification token
//   buyer_site_scans     carries auto-order state
//   outreach_campaigns / outreach_sends / outreach_events /
//   outreach_tickets / outreach_ticket_messages / email_campaigns
//                        re-importing send state risks duplicate email
//   custom_domains       verification token + provisioning state
//   opportunity_runs     run log, no user value
const APPLY_INSERT_ORDER = [
  "silos", "articles", "case_studies", "testimonials",
  "sites", "site_link_slots", "site_metrics_history",
  "projects", "project_keywords", "backlinks", "backlink_checks",
  "content_documents", "opportunities",
  "short_links", "link_blocklist", "link_reports",
  "bio_pages", "bio_links",
  "inquiries", "inquiry_messages", "messages", "reviews",
  "watchlists", "saved_searches", "contact_messages",
  "support_tickets", "support_ticket_messages",
  "outreach_imports", "outreach_suppressions", "outreach_contacts",
];

// Newer-wins updates: trusted trigger AND non-money AND not settings.
// exchange_matches is excluded (order references). sites is included but
// its price columns are money-adjacent — review the id list before applying.
const APPLY_UPDATE_NEWER = new Set(["articles", "sites"]);

// Creation timestamp where it is not created_at. Used for the --since
// guard and for reporting; a table with none of these cannot be applied.
const CREATED_COLUMN = {
  site_metrics_history: "recorded_at",
  backlink_checks: "checked_at",
  opportunities: "found_at",
  site_unlocks: "unlocked_at",
  withdrawal_requests: "requested_at",
  outreach_events: "occurred_at",
  link_clicks: "clicked_at",
};

// Text primary keys that are safe and useful to print. Other text keys
// (search_cache) belong to ephemeral tables, which are counts-only anyway.
const PRINTABLE_TEXT_PK = new Set(["admin_settings", "site_settings", "cron_runs"]);

const MAX_DIFF_ROWS = 200_000; // beyond this a table degrades to counts only
const ADVISORY_LOCK_KEY = 727_271_913;

// Aggregate money checks. Status labels and sums only — no per-user amounts
// ever leave this process. Amount columns are mixed integer/numeric, so
// sums are cast to text to avoid float rounding in the report.
const MONEY_TOTALS = [
  ["profiles", `SELECT count(*)::int AS rows, coalesce(sum(wallet_balance),0)::text AS wallet_balance, coalesce(sum(buyer_views_used),0)::text AS buyer_views_used FROM public.profiles`],
  ["wallet_ledger", `SELECT count(*)::int AS rows, coalesce(sum(amount),0)::text AS amount FROM public.wallet_ledger`],
  ["credits_ledger", `SELECT count(*)::int AS rows, coalesce(sum(amount),0)::text AS amount FROM public.credits_ledger`],
  ["payments", `SELECT status::text AS bucket, currency AS bucket2, count(*)::int AS rows, coalesce(sum(amount),0)::text AS amount FROM public.payments GROUP BY 1,2 ORDER BY 1,2`],
  ["orders", `SELECT status::text AS bucket, count(*)::int AS rows, coalesce(sum(price_amount),0)::text AS price_amount, coalesce(sum(commission_amount),0)::text AS commission_amount FROM public.orders GROUP BY 1 ORDER BY 1`],
  ["site_unlocks", `SELECT earning_status AS bucket, count(*)::int AS rows, coalesce(sum(price_paid),0)::text AS price_paid, coalesce(sum(platform_fee),0)::text AS platform_fee, coalesce(sum(seller_earning),0)::text AS seller_earning FROM public.site_unlocks GROUP BY 1 ORDER BY 1`],
  ["withdrawal_requests", `SELECT status AS bucket, count(*)::int AS rows, coalesce(sum(amount),0)::text AS amount, coalesce(sum(wallet_reserved),0)::text AS wallet_reserved FROM public.withdrawal_requests GROUP BY 1 ORDER BY 1`],
  ["usage_charges", `SELECT status AS bucket, count(*)::int AS rows, coalesce(sum(amount),0)::text AS amount FROM public.usage_charges GROUP BY 1 ORDER BY 1`],
  ["wallet_bonuses", `SELECT status AS bucket, count(*)::int AS rows, coalesce(sum(bonus_amount),0)::text AS bonus_amount, coalesce(sum(remaining),0)::text AS remaining FROM public.wallet_bonuses GROUP BY 1 ORDER BY 1`],
  ["coupons", `SELECT count(*)::int AS rows, coalesce(sum(redemption_count),0)::text AS redemption_count FROM public.coupons`],
  ["coupon_redemptions", `SELECT count(*)::int AS rows, coalesce(sum(discount_amount),0)::text AS discount_amount FROM public.coupon_redemptions`],
  ["referral_credits", `SELECT count(*)::int AS rows, coalesce(sum(amount),0)::text AS amount FROM public.referral_credits`],
  ["subscriptions", `SELECT status::text AS bucket, count(*)::int AS rows, coalesce(sum(price_amount),0)::text AS price_amount FROM public.subscriptions GROUP BY 1 ORDER BY 1`],
  ["press_release_orders", `SELECT status AS bucket, count(*)::int AS rows, coalesce(sum(total_amount),0)::text AS total_amount FROM public.press_release_orders GROUP BY 1 ORDER BY 1`],
  ["disputes", `SELECT status::text AS bucket, count(*)::int AS rows FROM public.disputes GROUP BY 1 ORDER BY 1`],
];

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const args = { flags: new Set(), values: new Map() };
  for (const arg of argv) {
    const match = /^--([a-z-]+)(?:=(.*))?$/.exec(arg);
    if (!match) throw new Error(`unrecognised argument shape (expected --name or --name=value)`);
    if (match[2] === undefined) args.flags.add(match[1]);
    else args.values.set(match[1], match[2]);
  }
  const known = new Set([
    "json", "apply", "execute", "freeze-confirmed", "help",
    "tables", "since", "max-ids", "backup-file", "confirm",
  ]);
  for (const name of [...args.flags, ...args.values.keys()]) {
    if (!known.has(name)) throw new Error(`unknown option --${name}`);
  }
  return args;
}

function fail(message) {
  console.error(`reconcile: ${message}`);
  process.exit(1);
}

// pg errors can embed host names and key values in message/detail. Report
// the SQLSTATE (or Node error code) and our own context, nothing else.
function safeError(error, context) {
  const code = error?.code ?? error?.name ?? "unknown";
  return new Error(`${context} failed (code ${code}); details withheld, see plan doc`);
}

// ---------------------------------------------------------------------------
// Connections
// ---------------------------------------------------------------------------

function clientFor(connectionString, label) {
  let host;
  try {
    host = new URL(connectionString).hostname;
  } catch {
    fail(`${label} connection string is not a valid URL`);
  }
  const local = ["localhost", "127.0.0.1", "::1"].includes(host);
  return new pg.Client({
    connectionString,
    ssl: local
      ? false
      : { rejectUnauthorized: process.env.RECONCILE_SSL_REJECT_UNAUTHORIZED !== "false" },
    connectionTimeoutMillis: 15_000,
    statement_timeout: 120_000,
    query_timeout: 130_000,
    application_name: "linklazy-reconcile-split-brain",
  });
}

async function openReadOnly(client, label) {
  try {
    await client.connect();
    // One snapshot per side, and identical rendering on both sides so the
    // server-side jsonb hash is comparable (timestamptz text depends on
    // the session TimeZone; numeric/jsonb/array rendering is canonical).
    await client.query("BEGIN TRANSACTION READ ONLY");
    await client.query("SET LOCAL TimeZone = 'UTC'");
    await client.query("SET LOCAL DateStyle = 'ISO, MDY'");
    await client.query("SET LOCAL statement_timeout = '120s'");
  } catch (error) {
    throw safeError(error, `${label} connect`);
  }
}

// ---------------------------------------------------------------------------
// Introspection — the live catalogs decide, not the Drizzle schema, so
// generated columns, identity columns, composite keys and drift are real.
// ---------------------------------------------------------------------------

async function introspect(client, label) {
  try {
    const tables = await client.query(
      `SELECT table_name, table_type FROM information_schema.tables
        WHERE table_schema = 'public' ORDER BY table_name`,
    );
    const columns = await client.query(
      `SELECT table_name, column_name, data_type, udt_name, is_generated,
              is_identity, ordinal_position
         FROM information_schema.columns
        WHERE table_schema = 'public'
        ORDER BY table_name, ordinal_position`,
    );
    const pks = await client.query(
      `SELECT c.relname AS table_name, a.attname AS column_name, k.ord
         FROM pg_index i
         JOIN pg_class c ON c.oid = i.indrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
         JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS k(attnum, ord) ON true
         JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = k.attnum
        WHERE i.indisprimary AND n.nspname = 'public'
        ORDER BY c.relname, k.ord`,
    );
    const result = { tables: new Map(), views: [] };
    for (const row of tables.rows) {
      if (row.table_type === "VIEW") result.views.push(row.table_name);
      else result.tables.set(row.table_name, { columns: [], pk: [] });
    }
    for (const row of columns.rows) {
      result.tables.get(row.table_name)?.columns.push({
        name: row.column_name,
        type: row.data_type,
        udt: row.udt_name,
        generated: row.is_generated !== "NEVER",
        identity: row.is_identity === "YES",
      });
    }
    for (const row of pks.rows) {
      result.tables.get(row.table_name)?.pk.push(row.column_name);
    }
    return result;
  } catch (error) {
    throw safeError(error, `${label} introspection`);
  }
}

const quote = (identifier) => `"${identifier.replaceAll('"', '""')}"`;
const iso = (epoch) =>
  epoch === null || epoch === undefined ? null : new Date(epoch * 1000).toISOString();

// ---------------------------------------------------------------------------
// Row fingerprints: primary key, timestamps and an md5 of the row computed
// inside the database. Row contents never reach this process in diff mode.
// Generated columns are excluded (derived; sites.domain follows url) and so
// is updated_at (compared separately — a timestamp-only change is not a
// content difference, and the target trigger rewrites it on any update).
// ---------------------------------------------------------------------------

async function fingerprints(client, table, meta, commonColumns, label) {
  const columnNames = new Set(meta.columns.map((c) => c.name));
  const created = CREATED_COLUMN[table] ?? "created_at";
  const epoch = (column, alias) =>
    columnNames.has(column)
      ? `extract(epoch FROM t.${quote(column)})::double precision AS ${alias}`
      : `NULL::double precision AS ${alias}`;
  const hashColumns = commonColumns.filter((c) => c !== "updated_at");
  const jsonArgs = hashColumns
    .map((c) => `'${c.replaceAll("'", "''")}', t.${quote(c)}`)
    .join(", ");
  const pkSelect = meta.pk
    .map((c, i) => `t.${quote(c)}::text AS pk${i}`)
    .join(", ");
  try {
    const { rows } = await client.query(
      `SELECT ${pkSelect},
              ${epoch("updated_at", "updated_epoch")},
              ${epoch(created, "created_epoch")},
              md5(jsonb_build_object(${jsonArgs})::text) AS hash
         FROM public.${quote(table)} t`,
    );
    const map = new Map();
    for (const row of rows) {
      const pk = meta.pk.map((_, i) => row[`pk${i}`]);
      map.set(pk.join("\u001f"), {
        pk,
        hash: row.hash,
        updated: row.updated_epoch,
        created: row.created_epoch,
      });
    }
    return map;
  } catch (error) {
    throw safeError(error, `${label} fingerprint ${table}`);
  }
}

async function rowCount(client, table, label) {
  try {
    const { rows } = await client.query(
      `SELECT count(*)::bigint AS n FROM public.${quote(table)}`,
    );
    return Number(rows[0].n);
  } catch (error) {
    throw safeError(error, `${label} count ${table}`);
  }
}

function displayPk(table, meta, pk) {
  // UUID and numeric keys, plus the named settings/cron keys, are printable.
  // Any other text key is withheld rather than guessed safe.
  const pkTypes = meta.pk.map(
    (name) => meta.columns.find((c) => c.name === name)?.type,
  );
  const safe =
    PRINTABLE_TEXT_PK.has(table) ||
    pkTypes.every((t) => ["uuid", "bigint", "integer", "smallint", "date"].includes(t));
  return safe ? pk.join("/") : "(text key withheld)";
}

const cap = (list, max) => ({
  count: list.length,
  ids: list.slice(0, max),
  truncated: list.length > max,
});

// ---------------------------------------------------------------------------
// Diff
// ---------------------------------------------------------------------------

async function diffTable(name, ctx) {
  const { source, target, sourceMeta, targetMeta, maxIds, sinceEpoch } = ctx;
  const group = GROUP_OF.get(name) ?? "unknown";
  const entry = { table: name, group, notes: [] };
  const s = sourceMeta.tables.get(name);
  const t = targetMeta.tables.get(name);

  if (!s || !t) {
    entry.present = { supabase: Boolean(s), postgres: Boolean(t) };
    if (s) entry.supabaseRows = await rowCount(source, name, "supabase");
    if (t) entry.postgresRows = await rowCount(target, name, "postgres");
    if (["user", "session", "account", "verification"].includes(name) && t && !s) {
      entry.notes.push("better-auth table, PostgreSQL-only by design; counts only");
      entry.expected = true;
    }
    return entry;
  }

  entry.supabaseRows = await rowCount(source, name, "supabase");
  entry.postgresRows = await rowCount(target, name, "postgres");

  const sCols = new Map(s.columns.map((c) => [c.name, c]));
  const tCols = new Map(t.columns.map((c) => [c.name, c]));
  const onlySource = [...sCols.keys()].filter((c) => !tCols.has(c));
  const onlyTarget = [...tCols.keys()].filter((c) => !sCols.has(c));
  const typeDrift = [...sCols.keys()].filter(
    (c) => tCols.has(c) && (sCols.get(c).type !== tCols.get(c).type || sCols.get(c).udt !== tCols.get(c).udt),
  );
  if (onlySource.length || onlyTarget.length || typeDrift.length) {
    entry.columnDrift = { supabaseOnly: onlySource, postgresOnly: onlyTarget, typeDrift };
    entry.notes.push("column drift: hashed on common columns; apply refuses this table");
  }
  if (s.pk.join() !== t.pk.join()) {
    entry.notes.push(`primary key differs (supabase [${s.pk}], postgres [${t.pk}]); counts only`);
    return entry;
  }
  if (group === "ephemeral") {
    entry.notes.push("ephemeral: counts only, never merged");
    entry.expected = true;
    return entry;
  }
  if (t.pk.length === 0) {
    entry.notes.push("no primary key: rows cannot be matched; counts only, manual review");
    return entry;
  }
  if (Math.max(entry.supabaseRows, entry.postgresRows) > MAX_DIFF_ROWS) {
    entry.notes.push(`over ${MAX_DIFF_ROWS} rows: counts only, narrow the question manually`);
    return entry;
  }

  // Common, non-generated columns in target order.
  const common = t.columns
    .filter((c) => sCols.has(c.name) && !c.generated && !sCols.get(c.name).generated)
    .map((c) => c.name);
  entry._common = common;
  const [sRows, tRows] = [
    await fingerprints(source, name, s, common, "supabase"),
    await fingerprints(target, name, t, common, "postgres"),
  ];
  entry._source = sRows;
  entry._target = tRows;

  const sourceOnly = [];
  const targetOnly = [];
  const differing = {
    supabaseNewer: [], postgresNewer: [], sameTimestamp: [], noTimestamp: [],
  };
  for (const [key, row] of sRows) {
    const other = tRows.get(key);
    if (!other) {
      sourceOnly.push(row);
      continue;
    }
    if (row.hash === other.hash) continue;
    const item = {
      id: displayPk(name, t, row.pk),
      supabaseUpdatedAt: iso(row.updated),
      postgresUpdatedAt: iso(other.updated),
      _key: key,
    };
    if (row.updated === null || other.updated === null) differing.noTimestamp.push(item);
    else if (row.updated > other.updated) differing.supabaseNewer.push(item);
    else if (other.updated > row.updated) differing.postgresNewer.push(item);
    else differing.sameTimestamp.push(item);
  }
  for (const [key, row] of tRows) if (!sRows.has(key)) targetOnly.push(row);

  const describe = (rows) =>
    rows.map((row) => ({
      id: displayPk(name, t, row.pk),
      createdAt: iso(row.created),
      updatedAt: iso(row.updated),
      ...(sinceEpoch !== null && row.created !== null
        ? { createdAfterCutover: row.created >= sinceEpoch }
        : {}),
    }));
  entry.supabaseOnly = cap(describe(sourceOnly), maxIds);
  entry.postgresOnly = cap(describe(targetOnly), maxIds);
  entry.differing = Object.fromEntries(
    Object.entries(differing).map(([kind, rows]) => [kind, cap(rows, maxIds)]),
  );
  entry._differingKeys = differing;
  entry._sourceOnlyRows = sourceOnly;
  if (!TRUSTED_UPDATED_AT.has(name) && tCols.has("updated_at")) {
    entry.notes.push("no set_updated_at trigger: newer/older labels are hints, not evidence");
  }
  if (!tCols.has("updated_at")) {
    entry.notes.push("no updated_at column: differing rows need manual review");
  }
  return entry;
}

async function moneyReport(source, target, sourceMeta, targetMeta, maxIds) {
  const report = { totals: [], wallet: {} };
  for (const [table, sql] of MONEY_TOTALS) {
    const sides = {};
    for (const [label, client, meta] of [
      ["supabase", source, sourceMeta],
      ["postgres", target, targetMeta],
    ]) {
      if (!meta.tables.has(table)) {
        sides[label] = null;
        continue;
      }
      try {
        sides[label] = (await client.query(sql)).rows;
      } catch (error) {
        throw safeError(error, `${label} money totals ${table}`);
      }
    }
    report.totals.push({
      table,
      ...sides,
      equal: JSON.stringify(sides.supabase) === JSON.stringify(sides.postgres),
    });
  }

  // Per-profile wallet comparison stays in memory: only ids are reported,
  // never a balance. Amounts are inspected by a human in the admin.
  const balances = {};
  for (const [label, client, meta] of [
    ["supabase", source, sourceMeta],
    ["postgres", target, targetMeta],
  ]) {
    if (!meta.tables.has("profiles")) continue;
    try {
      const { rows } = await client.query(
        `SELECT id::text AS id, wallet_balance, buyer_views_used FROM public.profiles`,
      );
      balances[label] = new Map(rows.map((r) => [r.id, r]));
      if (meta.tables.has("wallet_ledger")) {
        const mismatch = await client.query(
          `SELECT p.id::text AS id FROM public.profiles p
             LEFT JOIN (SELECT user_id, sum(amount) AS total
                          FROM public.wallet_ledger GROUP BY user_id) l
               ON l.user_id = p.id
            WHERE p.wallet_balance <> coalesce(l.total, 0) ORDER BY 1`,
        );
        report.wallet[`${label}LedgerMismatches`] = cap(
          mismatch.rows.map((r) => r.id), maxIds,
        );
      }
    } catch (error) {
      throw safeError(error, `${label} wallet check`);
    }
  }
  if (balances.supabase && balances.postgres) {
    const walletIds = [];
    const viewsIds = [];
    for (const [id, row] of balances.supabase) {
      const other = balances.postgres.get(id);
      if (!other) continue;
      if (row.wallet_balance !== other.wallet_balance) walletIds.push(id);
      if (row.buyer_views_used !== other.buyer_views_used) viewsIds.push(id);
    }
    report.wallet.walletBalanceDiffers = cap(walletIds.sort(), maxIds);
    report.wallet.buyerViewsUsedDiffers = cap(viewsIds.sort(), maxIds);
  }
  return report;
}

// The same real-world event can exist on both sides under different UUIDs
// (a webhook retried across the cutover, a coupon recreated). Primary-key
// diffing calls that one source-only plus one target-only row, and the
// totals may even agree. Match business keys in memory; report ids only,
// never a transaction id, idempotency key or coupon code.
const BUSINESS_KEYS = [
  ["payments", ["provider", "provider_txn_id"]],
  ["wallet_ledger", ["provider", "provider_txn_id"]],
  ["usage_charges", ["idempotency_key"]],
  ["coupons", ["code"]],
  ["site_unlocks", ["buyer_id", "site_id", "unlocked_at"]],
  ["outreach_events", ["dedupe_key"]],
];

async function businessKeyReport(source, target, sourceMeta, targetMeta, maxIds) {
  const findings = [];
  for (const [table, keyColumns] of BUSINESS_KEYS) {
    const metas = [sourceMeta.tables.get(table), targetMeta.tables.get(table)];
    const usable = metas.every(
      (m) => m && keyColumns.every((c) => m.columns.some((col) => col.name === c)),
    );
    if (!usable) continue;
    const keyExpr = keyColumns.map((c) => `${quote(c)}::text`).join(` || chr(31) || `);
    const notNull = keyColumns.map((c) => `${quote(c)} IS NOT NULL`).join(" AND ");
    const sides = [];
    for (const [label, client] of [["supabase", source], ["postgres", target]]) {
      try {
        const { rows } = await client.query(
          `SELECT id::text AS id, ${keyExpr} AS k FROM public.${quote(table)} WHERE ${notNull}`,
        );
        sides.push(new Map(rows.map((r) => [r.k, r.id])));
      } catch (error) {
        throw safeError(error, `${label} business keys ${table}`);
      }
    }
    const sameEventDifferentId = [];
    for (const [key, id] of sides[0]) {
      const other = sides[1].get(key);
      if (other && other !== id) sameEventDifferentId.push({ supabaseId: id, postgresId: other });
    }
    findings.push({
      table,
      keyColumns,
      sameEventDifferentId: cap(sameEventDifferentId, maxIds),
    });
  }
  return findings;
}

async function authReport(target, targetMeta, maxIds) {
  if (!targetMeta.tables.has("user") || !targetMeta.tables.has("profiles")) return null;
  try {
    const noUser = await target.query(
      `SELECT p.id::text AS id FROM public.profiles p
        LEFT JOIN public."user" u ON u.id = p.id WHERE u.id IS NULL ORDER BY 1`,
    );
    const noProfile = await target.query(
      `SELECT u.id::text AS id FROM public."user" u
        LEFT JOIN public.profiles p ON p.id = u.id WHERE p.id IS NULL ORDER BY 1`,
    );
    return {
      profilesWithoutBetterAuthUser: cap(noUser.rows.map((r) => r.id), maxIds),
      betterAuthUsersWithoutProfile: cap(noProfile.rows.map((r) => r.id), maxIds),
      note: "a Supabase-only profile needs a manually created better-auth user and a password reset; never copy password hashes between systems",
    };
  } catch (error) {
    throw safeError(error, "postgres auth check");
  }
}

// ---------------------------------------------------------------------------
// Apply (non-money only)
// ---------------------------------------------------------------------------

function planApply(entries, allowlist, sinceEpoch) {
  const plan = [];
  for (const table of APPLY_INSERT_ORDER.filter((t) => allowlist.includes(t))) {
    const entry = entries.find((e) => e.table === table);
    if (!entry?._source) {
      throw new Error(`${table}: no row-level diff available (missing, keyless or oversized); refusing`);
    }
    if (entry.columnDrift) throw new Error(`${table}: column drift; refusing to apply`);
    const inserts = [];
    const skippedOld = [];
    const skippedUndated = [];
    for (const row of entry._sourceOnlyRows) {
      if (row.created === null) skippedUndated.push(row);
      else if (row.created >= sinceEpoch) inserts.push(row);
      else skippedOld.push(row);
    }
    let updates = [];
    if (APPLY_UPDATE_NEWER.has(table)) {
      // Strictly newer in the source, changed at/after the cutover, and by
      // more than clock-skew noise. The UPDATE re-checks the timestamp.
      updates = entry._differingKeys.supabaseNewer
        .map((item) => ({
          key: item._key,
          source: entry._source.get(item._key),
          target: entry._target.get(item._key),
        }))
        .filter(({ source, target }) =>
          source.updated >= sinceEpoch && source.updated - target.updated > 5)
        .map(({ source }) => source);
    }
    plan.push({ table, entry, inserts, updates, skippedOld, skippedUndated });
  }
  return plan;
}

async function fetchRows(client, table, columns, pkColumn, ids) {
  if (ids.length === 0) return [];
  try {
    // Oldest first, so a self-referencing parent (silos) lands before
    // its children.
    const order = columns.includes("created_at") ? " ORDER BY created_at" : "";
    const { rows } = await client.query(
      `SELECT ${columns.map(quote).join(", ")} FROM public.${quote(table)}
        WHERE ${quote(pkColumn)}::text = ANY($1::text[])${order}`,
      [ids],
    );
    return rows;
  } catch (error) {
    throw safeError(error, `supabase fetch ${table}`);
  }
}

// node-postgres turns a JS array into a PostgreSQL array literal, which is
// wrong for a jsonb column; serialise JSON columns explicitly.
function bindValue(value, columnMeta) {
  if (value === null || value === undefined) return null;
  if (["jsonb", "json"].includes(columnMeta?.udt) && typeof value === "object") {
    return JSON.stringify(value);
  }
  return value;
}

async function executeApply(source, target, targetMeta, plan) {
  const results = [];
  await target.query("BEGIN");
  try {
    await target.query("SET LOCAL statement_timeout = '120s'");
    const lock = await target.query(
      "SELECT pg_try_advisory_xact_lock($1) AS ok", [ADVISORY_LOCK_KEY],
    );
    if (!lock.rows[0].ok) throw new Error("another reconciliation holds the advisory lock");

    for (const step of plan) {
      const meta = targetMeta.tables.get(step.table);
      if (meta.pk.length !== 1) throw new Error(`${step.table}: expected a single-column key`);
      const [pkColumn] = meta.pk;
      const columns = step.entry._common;
      const columnMeta = new Map(meta.columns.map((c) => [c.name, c]));
      let inserted = 0;
      let conflictSkipped = 0;
      let updated = 0;

      const insertRows = await fetchRows(
        source, step.table, columns, pkColumn, step.inserts.map((r) => r.pk[0]),
      );
      for (const row of insertRows) {
        // ON CONFLICT DO NOTHING with no target also absorbs unique-slug
        // collisions; an FK failure still aborts the whole transaction.
        const result = await target.query(
          `INSERT INTO public.${quote(step.table)} (${columns.map(quote).join(", ")})
           VALUES (${columns.map((_, i) => `$${i + 1}`).join(", ")})
           ON CONFLICT DO NOTHING`,
          columns.map((c) => bindValue(row[c], columnMeta.get(c))),
        ).catch((error) => { throw safeError(error, `postgres insert ${step.table}`); });
        if (result.rowCount === 1) inserted += 1;
        else conflictSkipped += 1;
      }

      if (step.updates.length) {
        const setColumns = columns.filter((c) => c !== pkColumn && c !== "updated_at");
        const updateRows = await fetchRows(
          source, step.table, columns, pkColumn, step.updates.map((r) => r.pk[0]),
        );
        const sourceUpdated = new Map(step.updates.map((r) => [r.pk[0], r.updated]));
        for (const row of updateRows) {
          const id = String(row[pkColumn]);
          const result = await target.query(
            `UPDATE public.${quote(step.table)}
                SET ${setColumns.map((c, i) => `${quote(c)} = $${i + 1}`).join(", ")}
              WHERE ${quote(pkColumn)}::text = $${setColumns.length + 1}
                AND extract(epoch FROM updated_at) < $${setColumns.length + 2}`,
            [
              ...setColumns.map((c) => bindValue(row[c], columnMeta.get(c))),
              id,
              sourceUpdated.get(id),
            ],
          ).catch((error) => { throw safeError(error, `postgres update ${step.table}`); });
          updated += result.rowCount;
        }
      }
      results.push({ table: step.table, inserted, conflictSkipped, updated });
    }
    await target.query("COMMIT");
    return results;
  } catch (error) {
    await target.query("ROLLBACK").catch(() => {});
    throw error;
  }
}

async function checkBackup(path) {
  let info;
  try {
    info = await stat(path);
  } catch {
    fail("--backup-file does not exist or is not readable");
  }
  const ageHours = (Date.now() - info.mtimeMs) / 3_600_000;
  if (!info.isFile() || info.size < 1024) fail("--backup-file is missing or implausibly small");
  if (ageHours > 24 || ageHours < -0.1) {
    fail("--backup-file must be a target dump taken within the last 24 hours");
  }
  return { bytes: info.size, ageHours: Number(ageHours.toFixed(2)) };
}

// ---------------------------------------------------------------------------
// Reporting
// ---------------------------------------------------------------------------

function stripInternal(value) {
  if (Array.isArray(value)) return value.map(stripInternal);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key, v]) => !key.startsWith("_") && v !== undefined)
        .map(([key, v]) => [key, stripInternal(v)]),
    );
  }
  return value;
}

function printHuman(report) {
  console.log(`Split-brain diff  ${report.generatedAt}  mode=${report.mode}`);
  console.log("source = Supabase (legacy)   target = AdminBolt PostgreSQL (authoritative)\n");
  for (const entry of report.tables) {
    const counts = `supabase=${entry.supabaseRows ?? "-"} postgres=${entry.postgresRows ?? "-"}`;
    let detail = "";
    if (entry.supabaseOnly) {
      const d = entry.differing;
      const differing = Object.values(d).reduce((n, v) => n + v.count, 0);
      detail =
        `  supabase-only=${entry.supabaseOnly.count} postgres-only=${entry.postgresOnly.count}` +
        ` differing=${differing} (supabase-newer=${d.supabaseNewer.count}` +
        ` postgres-newer=${d.postgresNewer.count} same-ts=${d.sameTimestamp.count}` +
        ` no-ts=${d.noTimestamp.count})`;
    }
    console.log(`${entry.group.padEnd(11)} ${entry.table.padEnd(28)} ${counts}${detail}`);
    for (const note of entry.notes ?? []) console.log(`            note: ${note}`);
    const show = (label, capped) => {
      if (!capped?.count) return;
      console.log(`            ${label}: ${capped.ids.map((i) => i.id ?? i).join(", ")}${capped.truncated ? " …" : ""}`);
    };
    show("supabase-only ids", entry.supabaseOnly);
    if (entry.differing) {
      show("differing supabase-newer", entry.differing.supabaseNewer);
      show("differing same/no timestamp", {
        count: entry.differing.sameTimestamp.count + entry.differing.noTimestamp.count,
        ids: [...entry.differing.sameTimestamp.ids, ...entry.differing.noTimestamp.ids],
        truncated: entry.differing.sameTimestamp.truncated || entry.differing.noTimestamp.truncated,
      });
    }
  }
  console.log("\nMoney totals (aggregates only; balances are never printed):");
  for (const total of report.money.totals) {
    console.log(`  ${total.table.padEnd(24)} ${total.equal ? "EQUAL" : "DIFFERS"}`);
    if (!total.equal) {
      console.log(`    supabase: ${JSON.stringify(total.supabase)}`);
      console.log(`    postgres: ${JSON.stringify(total.postgres)}`);
    }
  }
  console.log(`  wallet checks: ${JSON.stringify(report.money.wallet)}`);
  if (report.auth) console.log(`\nAuth: ${JSON.stringify(report.auth)}`);
  for (const f of report.businessKeys ?? []) {
    if (f.sameEventDifferentId.count) {
      console.log(`Same event, different id (${f.table}, key ${f.keyColumns.join("+")}): ${JSON.stringify(f.sameEventDifferentId)}`);
    }
  }
  if (report.unknownTables.length) {
    console.log(`\nUNKNOWN tables (not in the registry, never applied): ${report.unknownTables.join(", ")}`);
  }
  if (report.apply) console.log(`\nApply: ${JSON.stringify(report.apply, null, 2)}`);
  console.log(`\nActionable differences: ${report.actionable ? "YES — review above" : "none"}`);
}

// ---------------------------------------------------------------------------

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.flags.has("help")) {
    console.log("See the header of scripts/reconcile-split-brain.mjs and docs/split-brain-reconciliation.md");
    return 0;
  }
  const sourceUrl = process.env.RECONCILE_SUPABASE_DATABASE_URL;
  const targetUrl = process.env.RECONCILE_PG_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!sourceUrl) fail("RECONCILE_SUPABASE_DATABASE_URL is not set");
  if (!targetUrl) fail("RECONCILE_PG_DATABASE_URL (or DATABASE_URL) is not set");
  if (sourceUrl === targetUrl) fail("source and target connection strings are identical");

  const maxIds = Math.min(1000, Math.max(0, Number(args.values.get("max-ids") ?? 200) || 0));
  const sinceRaw = args.values.get("since") ?? null;
  const sinceEpoch = sinceRaw ? Date.parse(sinceRaw) / 1000 : null;
  if (sinceRaw && !Number.isFinite(sinceEpoch)) fail("--since must be an ISO timestamp");

  const requested = (args.values.get("tables") ?? "")
    .split(",").map((t) => t.trim()).filter(Boolean);
  const apply = args.flags.has("apply");
  const execute = args.flags.has("execute");
  if (execute && !apply) fail("--execute needs --apply");

  let backup = null;
  if (apply) {
    if (requested.length === 0) fail("--apply needs an explicit --tables allowlist");
    if (sinceEpoch === null) fail("--apply needs --since=<cutover ISO time>");
    for (const table of requested) {
      if (!APPLY_INSERT_ORDER.includes(table)) {
        fail(
          `${table} is not apply-eligible (group: ${GROUP_OF.get(table) ?? "unknown"}). ` +
          "Money, auth, settings, ephemeral and side-effecting tables are manual only; " +
          "there is no override flag.",
        );
      }
    }
    if (execute) {
      if (!args.flags.has("freeze-confirmed")) fail("--execute needs --freeze-confirmed (writes and crons paused)");
      if (args.values.get("confirm") !== "RECONCILE-NON-MONEY") {
        fail("--execute needs --confirm=RECONCILE-NON-MONEY");
      }
      const backupFile = args.values.get("backup-file");
      if (!backupFile) fail("--execute needs --backup-file=<fresh target dump>");
      backup = await checkBackup(backupFile);
    }
  }

  const source = clientFor(sourceUrl, "supabase");
  const target = clientFor(targetUrl, "postgres");
  try {
    await openReadOnly(source, "supabase");
    await openReadOnly(target, "postgres");
    const [sourceMeta, targetMeta] = [
      await introspect(source, "supabase"),
      await introspect(target, "postgres"),
    ];

    const all = new Set([
      ...GROUP_OF.keys(), ...sourceMeta.tables.keys(), ...targetMeta.tables.keys(),
    ]);
    const names = [...all]
      .filter((name) => apply || requested.length === 0 || requested.includes(name))
      .sort((a, b) =>
        (GROUP_OF.get(a) ?? "z").localeCompare(GROUP_OF.get(b) ?? "z") || a.localeCompare(b));

    const entries = [];
    for (const name of names) {
      entries.push(await diffTable(name, {
        source, target, sourceMeta, targetMeta, maxIds, sinceEpoch,
      }));
    }
    const money = await moneyReport(source, target, sourceMeta, targetMeta, maxIds);
    const auth = await authReport(target, targetMeta, maxIds);
    const businessKeys = await businessKeyReport(source, target, sourceMeta, targetMeta, maxIds);

    const unknownTables = entries.filter((e) => e.group === "unknown").map((e) => e.table);
    const actionable =
      unknownTables.length > 0 ||
      money.totals.some((t) => !t.equal) ||
      businessKeys.some((f) => f.sameEventDifferentId.count > 0) ||
      entries.some((e) =>
        !e.expected &&
        ((e.supabaseOnly?.count ?? 0) > 0 ||
          Object.values(e.differing ?? {}).some((v) => v.count > 0) ||
          (e.present && e.present.supabase && !e.present.postgres)));

    const report = {
      generatedAt: new Date().toISOString(),
      mode: execute ? "apply-execute" : apply ? "apply-dry-run" : "diff-read-only",
      since: sinceRaw,
      views: { supabase: sourceMeta.views, postgres: targetMeta.views },
      tables: entries,
      money,
      auth,
      businessKeys,
      unknownTables,
      actionable,
    };

    if (apply) {
      const plan = planApply(entries, requested, sinceEpoch);
      report.apply = {
        dryRun: !execute,
        backup,
        plan: plan.map((step) => ({
          table: step.table,
          inserts: cap(step.inserts.map((r) => r.pk.join("/")), maxIds),
          newerUpdates: cap(step.updates.map((r) => r.pk.join("/")), maxIds),
          skippedCreatedBeforeCutover: step.skippedOld.length,
          skippedUndated: step.skippedUndated.length,
        })),
      };
      if (execute) {
        // End the read-only snapshot, then write in one fresh transaction.
        // The freeze is what makes the gap safe; ON CONFLICT and the
        // updated_at guard cover a stray writer anyway.
        await target.query("COMMIT");
        report.apply.results = await executeApply(source, target, targetMeta, plan);
        report.apply.note =
          "re-run the read-only diff now; updated articles/sites carry a fresh " +
          "target updated_at from the trigger, which is expected";
      }
    }

    const clean = stripInternal(report);
    if (args.flags.has("json")) console.log(JSON.stringify(clean, null, 2));
    else printHuman(clean);
    return actionable && !execute ? 2 : 0;
  } finally {
    await source.end().catch(() => {});
    await target.end().catch(() => {});
  }
}

main()
  .then((code) => { process.exitCode = code; })
  .catch((error) => {
    console.error(`reconcile: ${error.message}`);
    process.exitCode = 1;
  });
