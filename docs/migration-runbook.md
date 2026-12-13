# LinkLazy migration runbook — Supabase → AdminBolt PostgreSQL

Target: AdminBolt PostgreSQL, database `linklazy_db`, user
`linklazy_user`, host `localhost`, port `5432` (password only in the
AdminBolt panel). Stack: Drizzle ORM + `pg` + better-auth (Batch 2).
No dual-write: signup-closed freeze, copy, verify, cut over.

## Current state (Batch 1)

- Live schema dump (public + auth, schema-only) taken via GitHub
  Actions `pg_dump` through the Supabase session pooler
  (`aws-0-ap-southeast-2.pooler.supabase.com:5432`).
- `lib/db/schema.ts` generated from the dump by
  `scripts/gen-drizzle-schema.mjs` — 78 public tables, 17 enums.
  Check constraints, indexes, triggers, functions and RLS policies are
  NOT in the Drizzle schema; they come from the SQL dump at restore
  time. FKs to `auth.users` are omitted (better-auth replaces the auth
  schema; user UUIDs are preserved so `profiles.id` etc. still match).
- `lib/db/client.ts` is a lazy pool — nothing in the live app imports
  it yet, so production is unaffected.

## Backup rules

1. Before any cutover step: fresh `pg_dump` (schema + data) of
   Supabase via session pooler; store the artifact outside the repo.
   Supabase Free has no downloadable backups — this dump IS the backup.
2. Keep the final Supabase dump until production has run stably on
   AdminBolt for at least 2 weeks. Do not delete the Supabase project
   before then.
3. On AdminBolt, dump `linklazy_db` before every destructive step
   (restore, truncate, re-copy).

## Staging restore (pre-cutover)

1. Create the schema on AdminBolt from the dump, public schema only,
   stripping Supabase-specific pieces (RLS policies referencing
   `auth.uid()`, `extensions` schema references, realtime publication).
   Keep: tables, enums, PK/FK, check constraints, indexes, triggers
   and money functions that do not depend on `auth.*`.
2. better-auth tables are created by its own migration (Batch 2);
   map existing user UUIDs 1:1, force password reset for beta users.
3. Copy data in FK-safe order (parents first), e.g.:
   `profiles` → `sites`, `articles`, `silos`, `pricing_plans` →
   `orders`, `payments`, `wallet_ledger`, `credits_ledger` →
   `disputes`, `reviews`, `messages`, `notifications` → the rest.
   Use `COPY`/`pg_dump --data-only` with `--disable-triggers` where
   FK order is circular, then re-enable and verify.
4. Reset sequences/identity columns after data copy
   (`setval` to max id) for `link_clicks`, `api_usage_log`, `task_logs`.

## Cutover (signup stays closed throughout)

1. Freeze: confirm signup closed, pause cron jobs, note the time.
2. Final data dump from Supabase + restore into `linklazy_db`.
3. Set `DATABASE_URL` (+ better-auth vars) in AdminBolt app env.
4. Deploy the cutover build (GitHub Actions → AdminBolt).
5. Run verification queries (below) + smoke tests: login, password
   reset, browse/search counts, listing unlock (PPV), wallet balance,
   order flow, bKash/PayPal callbacks in test mode, short-link
   redirect, support ticket, cron endpoints.
6. Re-enable cron jobs. Owner enables signup himself when ready.
7. Rollback: redeploy previous build + restore Supabase env vars;
   Supabase data is untouched by the copy, so rollback loses only
   writes made after cutover — keep the freeze until verified.

## Verification queries

```sql
-- row counts per table (compare Supabase vs AdminBolt)
SELECT relname, n_live_tup FROM pg_stat_user_tables ORDER BY relname;

-- money reconciliation
SELECT count(*), sum(amount) FROM wallet_ledger;
SELECT status, count(*) FROM orders GROUP BY status;
SELECT status, count(*) FROM sites GROUP BY status; -- approved = live count
SELECT min(price_amount) FROM sites WHERE status = 'approved'; -- >= 3125

-- orphan checks (examples)
SELECT count(*) FROM sites s LEFT JOIN profiles p ON p.id = s.owner_id
WHERE p.id IS NULL;
SELECT count(*) FROM orders o LEFT JOIN profiles p ON p.id = o.buyer_id
WHERE p.id IS NULL;
```

Counts, wallet sums and order-status totals must match the source
exactly before signup is opened.
