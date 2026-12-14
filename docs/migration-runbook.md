# LinkLazy migration runbook — Supabase → AdminBolt PostgreSQL

> **HISTORICAL (Batch G):** the cutover described here is done and the flags, migrate endpoint and one-off workflows are removed. Kept for the verification queries and provenance; do not re-run its steps. Current ops: `docs/SETUP.md`, `docs/BACKUP_PLAN.md`, `docs/migration-env.md`.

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

## Batch 10 cutover checklist (prep done 2026-12-13, flags still OFF)

Prep artifacts: `scripts/cutover/triggers.sql`, `docs/migration-triggers.md`,
workflows `trigger-verify.yml`, `auth-users-copy.yml`, `final-sync.yml`,
migrate endpoint reports (`?report=triggers|counts|reconcile`) + upsert mode.
One-time setup: add repo secret `MIGRATE_TOKEN` (same value already used in
`data-copy.yml`; copy from there into the secret, then remove it from that
file in the cleanup step).

Rehearsal (no freeze, safe anytime):
- [ ] `trigger-verify.yml` mode=verify → note missing triggers
- [ ] mode=apply → re-run verify, missing = []
- [ ] `auth-users-copy.yml` dry_run=true → source user count
- [ ] dry_run=false → reconcile shows authUsers = profiles (± admin-only rows),
      profilesNoAuthUser explained
- [ ] Test reset email reaches a beta inbox (AUTH_PG still off; use staging
      or wait for cutover smoke test)

Cutover (owner approval first; signup stays closed throughout):
- [ ] Freeze: signup closed confirmed, 9 panel crons paused, time noted
- [ ] `final-sync.yml` with confirm_freeze=FREEZE → backup artifact saved,
      RECONCILIATION OK (counts equal, wallet mismatches 0, min price ≥ 3125)
- [ ] `auth-users-copy.yml` dry_run=false (final, catches late signups)
- [ ] `trigger-verify.yml` mode=apply + verify (missing = [])
- [ ] Panel env: `AUTH_PG=on`, `DB_WRITES=on` (DB_READS already on), restart
- [ ] Smoke: admin login after reset, beta reset flow, signup blocked
      (page + direct API), banned user rejected, dashboard overview/sites/
      orders/wallet, PPV unlock, wallet top-up callback test, order flow,
      short-link redirect, support ticket, cron endpoints manually
- [ ] Send forced-reset comms (owner-approved copy) to beta users
- [ ] Re-enable panel crons; watch first runs
- [ ] Rollback if smoke fails: flags off + restart (Supabase untouched;
      only post-cutover PG writes are lost — keep freeze until verified)

Cleanup (after 2 stable weeks):
- [ ] Remove `app/api/migrate/import/route.ts`, workflows data-copy /
      trigger-verify / auth-users-copy / final-sync, `MIGRATE_TOKEN` secret
- [ ] Narrow GitHub Deploy API key; delete Supabase project last
- [ ] Owner opens signup himself when ready
