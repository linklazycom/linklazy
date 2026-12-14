# Split-brain reconciliation — Supabase vs AdminBolt PostgreSQL

Plan and tooling for proving (not assuming) what diverged between the two
databases after the 2026-12-13 cutover, and for merging the safe part.
Companion script: `scripts/reconcile-split-brain.mjs` — read-only by
default, never yet run against any database.

## 1. What happened, and what we honestly expect

- 2026-12-13: data and auth were cut over to AdminBolt PostgreSQL —
  1,592 listings, 7 auth users, wallet mismatch 0 at sync time. Flags
  sent auth, money writes and some reads to PostgreSQL.
- But most application code was never converted (full audit,
  2026-12-14: 294 code files importing Supabase, 284 with no flag at
  all). Unconverted pages, API routes and crons kept **writing to
  Supabase** while flagged paths wrote to PostgreSQL. That is the
  split-brain window: from the cutover sync until the last Supabase
  writer is deployed away (Batches A–F, deploying serially from
  2026-12-14; Batch A went live 2026-12-14).
- Signup has been closed throughout, the user base is a handful of beta
  accounts, and several broken paths could not write at all (for
  example the PPV unlock route rejected PostgreSQL users before its
  database branch). PPV prices were deliberately mirrored to **both**
  databases, so `sites` price columns should already agree.
- **The delta may therefore be near zero. That is a hypothesis, not a
  finding.** Admin edits, cron runs (metrics, link checks, rollups,
  page views, task runs), support/contact submissions, short-link and
  bio counters, and any beta user activity in unconverted screens all
  had somewhere to land. Nobody may remove the Supabase env vars, pause
  the project, or open signup on the strength of "probably nothing
  changed" — the diff in §5 is the proof, and §9 is the sign-off.

Authoritative side: **AdminBolt PostgreSQL, always.** Supabase is a
legacy source to be mined for rows PostgreSQL missed. Nothing is ever
written back to Supabase, and nothing is ever deleted on either side by
this process.

## 2. Ground rules (enforced in the script, not just written here)

1. **Money is never auto-merged.** No flag applies a money, auth,
   settings or ephemeral table. Balances in particular are never copied,
   averaged, summed or "newer-wins" — a balance is the result of a
   ledger, and the only safe fix is a human deciding which real-world
   events happened and replaying them through the normal ledger path
   (§7).
2. **`updated_at` is evidence on only 9 tables.** Only `articles`,
   `exchange_matches`, `orders`, `payments`, `profiles`,
   `site_settings`, `sites`, `subscriptions` (via `set_updated_at`) and
   `pricing_plans` (its own function) have a BEFORE UPDATE trigger
   (`docs/migration-triggers.md`). Everywhere else `updated_at` is an
   insert-time default unless app code happened to set it. The script
   still labels differing rows newer/older, but flags the label as a
   hint, and apply mode does newer-wins updates for `articles` and
   `sites` only.
3. **No tombstones, so no resurrection.** A Supabase-only row created
   before the cutover is indistinguishable from a row deliberately
   deleted in PostgreSQL. Apply mode therefore inserts only rows created
   at/after `--since` (the cutover moment) and reports the rest.
   PostgreSQL-only rows are expected (post-cutover writes) and are never
   treated as errors by themselves.
4. **Counters cannot be added.** `short_links.click_count`,
   `bio_pages.view_count`, `bio_links.click_count`,
   `profiles.buyer_views_used`, `coupons.redemption_count`: without the
   cutover baseline, summing the two sides double-counts everything
   before 2026-12-13, and newer-wins loses the other side's increments.
   PostgreSQL wins; if a counter delta ever matters commercially, it is
   a manual adjustment with a note, not arithmetic in a script.
5. **Ids, counts, timestamps and aggregate totals only.** The diff hashes
   rows inside each database; row contents never reach the script in
   diff mode, per-user balances are compared in memory and reported as
   ids, and database errors are reduced to SQLSTATE codes because pg
   error details can embed key values. The report is safe to paste into
   a work log; the databases and dumps are not.
6. **Side effects count as writes.** Queued `tasks`, outreach send state
   and email campaigns are not imported: re-running a task or re-sending
   outreach is worse than losing a log row. `notifications` are not
   imported either — insert triggers on messages/reviews/matches
   recreate them, so importing both duplicates them.

## 3. Table inventory and merge rules

78 public tables from `lib/db/schema.ts` plus the 4 better-auth tables
from `lib/auth/schema.ts` = 82. The script carries the same registry and
reports anything else it finds as **unknown** (never applied). Views
(`sites_public`, `public_profile_cards`, `wallet_reconciliation`) hold no
data; the script lists which views exist on each side so a missing
PostgreSQL view is visible, but recreating views is Batch A/B work, not
reconciliation.

### 3.1 Money — manual only, apply refuses (17)

`profiles` (carries `wallet_balance`, plans, quotas — that is why it is
here and not in auth), `wallet_ledger`, `credits_ledger`, `orders`,
`payments`, `site_unlocks`, `withdrawal_requests`, `coupons`,
`coupon_redemptions`, `usage_charges`, `wallet_bonuses`,
`referral_credits`, `subscriptions`, `disputes` (escrow outcomes),
`press_release_orders`, `press_release_order_items`,
`press_release_fulfillment` (supplier cost).

Rule: diff + aggregate totals + business-key duplicate check, then §7.
Notes that matter when reading the diff:

- `wallet_ledger` is append-only (trigger) and `wallet_balance` should
  equal the sum of a user's ledger rows; the script checks that
  invariant on **each** side separately, because a side that is
  internally inconsistent cannot be merged until it is understood.
- The same payment can exist on both sides under different UUIDs (a
  webhook retried across the cutover). Primary-key diffing shows that as
  one source-only plus one target-only row and the totals may even
  agree, so the script also matches `payments`/`wallet_ledger` by
  provider + transaction id, `usage_charges` by idempotency key,
  `coupons` by code and `site_unlocks` by buyer+site+time — in memory,
  ids only in the report.
- `press_release_order_items` has no timestamp at all and
  `site_unlocks`/`withdrawal_requests` have no `updated_at`
  (`unlocked_at`/`requested_at` instead): differing rows there are
  manual by construction.
- Non-money `profiles` fields (name, bio, avatar, flags) are also
  manual, because the row cannot be split safely by a generic script.
  With 7 users this is minutes of admin work if the diff shows anything.
  Watch `is_banned`/`is_suspended` in particular: a ban applied in one
  database only must end up applied in PostgreSQL.

### 3.2 Auth and credentials — PostgreSQL wins (8)

`user`, `session`, `account`, `verification` (better-auth,
PostgreSQL-only by design — Supabase kept identity in its `auth` schema,
which this script never reads; reported as counts and marked expected),
plus `api_keys`, `api_providers`, `outreach_connection`,
`short_link_secrets`.

Rule: never copied in either direction. Copying a credential row back
could resurrect a revoked API key; provider keys are encrypted with a
secret that changed during the move and several already need re-entry
by hand. Two checks instead: profiles without a better-auth user, and
better-auth users without a profile. A Supabase-only profile (someone
who registered through the old form while signup was supposedly closed,
or an admin-created account) is fixed by creating the better-auth user
manually and sending a password reset — **never by copying password
hashes between systems**. Sessions and verification tokens are simply
abandoned; users log in again.

### 3.3 Content and listings (20)

`sites`, `site_link_slots`, `site_verifications`,
`site_metrics_history`, `articles`, `silos`, `case_studies`,
`testimonials`, `reviews`, `inquiries`, `inquiry_messages`, `messages`,
`exchange_matches`, `watchlists`, `saved_searches`, `buyer_site_scans`,
`contact_messages`, `support_tickets`, `support_ticket_messages`,
`notifications`.

Rule: Supabase-only rows created at/after the cutover may be inserted
(allowlisted subset below); differing rows are newer-wins **only** for
`articles` and `sites` (trusted trigger, source strictly newer by more
than clock-skew noise, changed at/after the cutover, timestamp re-checked
inside the UPDATE). Everything else differing is PostgreSQL-wins unless a
human says otherwise.

- `sites.domain` is a generated column: excluded from hashing and from
  every write; it follows `url`. `sites` price/PPV columns are
  money-adjacent — PPV prices were mirrored to both sides, so a
  Supabase-newer site row deserves a look at the id list before it is
  allowed to overwrite PostgreSQL.
- Inserting `messages`/`reviews` fires the notification triggers, and
  `support_ticket_messages` touches its ticket. That is acceptable and
  arguably correct (the recipient gets told), but expect it; do not run
  apply during a demo.
- Not apply-eligible despite being content: `notifications` (above),
  `exchange_matches` (references orders; insert trigger notifies),
  `site_verifications` (verification token), `buyer_site_scans`
  (auto-order state). Manual if the diff shows rows.
- A Supabase-only `messages`/`reviews` row whose order exists only in
  Supabase will fail its foreign key and roll back the whole apply
  transaction. That is deliberate: money first (§7), then re-run.

### 3.4 Subsystems (22)

`short_links`, `link_blocklist`, `link_reports`, `bio_pages`,
`bio_links`, `projects`, `project_keywords`, `backlinks`,
`backlink_checks`, `content_documents`, `opportunities`,
`opportunity_runs`, `outreach_campaigns`, `outreach_contacts`,
`outreach_events`, `outreach_imports`, `outreach_sends`,
`outreach_suppressions`, `outreach_tickets`,
`outreach_ticket_messages`, `custom_domains`, `email_campaigns`.

Rule: same insert-only rule as content for the low-risk subset
(`short_links`, `link_blocklist`, `link_reports`, `bio_pages`,
`bio_links`, `projects`, `project_keywords`, `backlinks`,
`backlink_checks`, `content_documents`, `opportunities`,
`outreach_imports`, `outreach_suppressions`, `outreach_contacts` — in
FK-safe order, suppressions before contacts so the suppression triggers
do their job). No newer-wins updates here: none of these tables has a
trusted `updated_at`.

- `outreach_suppressions` is the one table where losing a Supabase-only
  row has a real-world cost (emailing someone who unsubscribed). If the
  diff shows any, they are the first thing to merge, ahead of schedule
  if necessary.
- Not apply-eligible: `outreach_campaigns`, `outreach_sends`,
  `outreach_events`, `outreach_tickets`, `outreach_ticket_messages`,
  `email_campaigns` (send state; duplicate-email risk — a human decides
  whether a campaign that only exists in Supabase was real),
  `custom_domains` (verification token + provisioning state, and
  provisioning is being reworked anyway), `opportunity_runs` (run log).
- `short_links` counters and `bio_*` counters: PostgreSQL wins (§2.4).
  A Supabase-only short link whose slug now collides in PostgreSQL is
  skipped by `ON CONFLICT DO NOTHING` and counted as conflict-skipped —
  read that count, it means a human has a slug to rename.

### 3.5 Settings and catalog — manual only (5)

`admin_settings`, `site_settings`, `pricing_plans`,
`press_release_products`, `ad_slots`.

Rule: PostgreSQL wins, diff reviewed key by key (settings keys are the
one text primary key the script prints). `site_settings` has a trusted
trigger and it still does not get newer-wins: these rows can carry the
signup switch, payment switches and prices, and a stale or experimental
Supabase value must never silently reopen signup or reprice a plan. With
this few rows, manual is also simply faster than arguing about it.

### 3.6 Ephemeral — counts only, never merged (10)

`tasks`, `task_logs`, `cron_runs`, `rate_limit_events`, `search_cache`,
`page_views`, `link_clicks`, `link_click_rollups`, `api_usage_log`,
`admin_logs`.

Rule: counts in the report, nothing else. `api_usage_log`,
`link_clicks` and `task_logs` have identity keys with independent
sequences on each side, so equal ids do not mean equal rows;
`link_click_rollups` has a composite key and no timestamp;
`search_cache` keys can contain search text. Losing a few days of page
views and click logs is accepted — note the gap if analytics are ever
presented as continuous. `admin_logs` is the one arguable loss (audit
trail): if the count delta is large, keep the Supabase dump as the
archive of record rather than merging logs into production.
`cron_runs` counts are still worth reading: they show which crons were
actually running against which database during the window.

### 3.7 Schema drift, keyless and oversized tables

The script introspects both live catalogs instead of trusting the
Drizzle schema. Column drift (missing or differently-typed columns) is
reported by name, rows are hashed on the common non-generated columns,
and apply refuses that table outright. A table with no primary key, a
different primary key on each side, or over 200,000 rows degrades to
counts only with a note. None of these is expected; any of them appearing
is a finding in its own right.

## 4. Access: what is needed, and the safest route

Two facts shape this:

- The Supabase database password was deleted from GitHub secrets during
  cleanup. **The owner must re-supply it through a secure route** —
  entered by him directly into the panel env or a local chmod-600 file,
  never in chat, never committed, never a permanent GitHub secret again.
  Resetting the Supabase database password first is cleaner than
  remembering the old one, and rotating it again afterwards closes the
  window. Use the **session pooler or direct** connection: the script
  holds one read-only transaction with `SET LOCAL`, which a transaction
  pooler will not honour.
- AdminBolt PostgreSQL is **localhost-only**. No laptop, CI runner or
  cloud browser can reach it, and opening remote database access for a
  one-off reconciliation is not an acceptable trade.

Environment names the script reads (values never in the repo):
`RECONCILE_SUPABASE_DATABASE_URL`, `RECONCILE_PG_DATABASE_URL` (falls
back to the app's `DATABASE_URL`), and only if a remote certificate
genuinely cannot be verified, `RECONCILE_SSL_REJECT_UNAUTHORIZED=false`.

Routes, best first:

1. **Offline diff from dumps (recommended for the diff).** Owner takes a
   PostgreSQL dump from the AdminBolt panel and a Supabase dump himself,
   restores both into two throwaway local databases, and runs the script
   against those. No production endpoint, no new secret anywhere, no
   network path between the two production systems, and the diff can be
   re-run as often as questions come up. Costs: dumps contain real user
   data — encrypted at rest, deleted when sign-off is done, never
   uploaded as a CI artifact unencrypted; and a dump is a snapshot, so
   the final diff needs dumps taken inside the freeze window (§5).
2. **One-off command on the server (needed only if apply is).** If
   AdminBolt offers a command cron or terminal for the account — this is
   **not yet verified**; the known panel crons are HTTP calls to
   `/api/cron/*`, and the backup plan's `pg_dump` cron is still a plan —
   run the script there once: confirm `scripts/` is actually in the
   deployed bundle (or place the single file outside the web root),
   credentials in a chmod-600 env file outside the web root, output to a
   private file, then delete the cron entry and the env file and rotate
   the Supabase password. The `pg` dependency is already in the app
   bundle.
3. **Rejected: re-adding a migrate/reconcile HTTP endpoint.** The old one
   was removed for good reason; a temporary public route that can read
   two databases and write one of them, however token-gated, is the
   largest attack surface of any option here and tends to become
   permanent. Also rejected: permanent GitHub secret + workflow (CI
   cannot reach localhost PostgreSQL anyway, so it solves nothing), and
   opening remote PostgreSQL access.

If route 2 turns out not to exist on AdminBolt and the delta is the
handful of rows we expect, the honest fallback is: diff offline, then
make the few fixes by hand through the admin UI or the panel's database
tool, with the diff report as the checklist. A script is a means, not a
requirement.

## 5. Sequence

An early sizing diff (route 1, any recent dumps) is welcome at any time
and changes nothing. The **final** reconciliation runs once, after
Batches A–F are all live — running it while Supabase writers still exist
just schedules a second one.

1. **Confirm the writers are gone.** A–F deployed; code search shows no
   functional Supabase client left; crons point at converted routes.
   Note the exact cutover timestamp from the 2026-12-13 sync records —
   it is the `--since` value, and guessing midnight is how pre-cutover
   rows get resurrected. If the exact moment cannot be recovered, use
   the latest defensible time (end of the sync window) and review the
   skipped-older rows by hand.
2. **Freeze window, short and announced to nobody because signup is
   closed.** Pause the panel crons, keep signup closed, avoid admin edits
   and beta-user activity for the duration. Do not stop the app outright
   unless necessary: payment webhooks that bounce may or may not retry,
   and a quiet window at low traffic achieves the same thing. Record
   freeze start/end.
3. **Backups, both sides, inside the freeze.** PostgreSQL `pg_dump -Fc`
   (or the panel equivalent) outside the web root, size checked,
   `pg_restore --list` sanity-checked; Supabase dump likewise. Supabase
   free tier has no downloadable backups — this dump is the backup, and
   it is kept until well after sign-off. The PostgreSQL dump is also the
   `--backup-file` apply mode insists on (under 24 hours old).
4. **Diff.** `node scripts/reconcile-split-brain.mjs --since=<cutover>`
   (add `--json` for the record). Read it in group order: unknown
   tables and column drift first (they invalidate assumptions), then
   money totals and wallet checks, business-key duplicates, auth checks,
   then row deltas. Exit code 2 means actionable differences; 0 means
   none — PostgreSQL-only rows and ephemeral counts never fail the run.
5. **Review and decide, in writing.** Every Supabase-only or differing
   non-ephemeral row gets a disposition: merge, PostgreSQL-wins, or
   manual fix. This is the step that makes "near zero" a finding.
6. **Apply non-money, if there is anything to apply.** Dry run first
   (`--apply --tables=... --since=...` prints the plan and writes
   nothing), check the plan against the review, then execute with the
   full set of guards (§6). One transaction, advisory-locked; any
   foreign-key failure rolls the whole thing back.
7. **Money by hand** (§7), then settings key by key, then auth fixes.
8. **Verify** (§8). Re-run the read-only diff; the only remaining
   differences should be the ones the review explicitly accepted
   (PostgreSQL-only rows, ephemeral counts, PostgreSQL-wins rows, and
   fresh `updated_at` on articles/sites the trigger just touched —
   `updated_at` is excluded from the row hash, so these should not even
   show as differing).
9. **Unfreeze.** Crons back on, watch first runs.
10. **Only then** remove Supabase env vars (Batch G), rotate the Supabase
    database password and service-role key, and keep the final Supabase
    dump offline. Deleting or pausing the Supabase project is a separate
    decision at least two stable weeks later, per the runbook.

## 6. The script, precisely

`scripts/reconcile-split-brain.mjs`, Node 22, `pg` only. Syntax-checked
(`node --check`); **not run against any database** — first real run is
the sizing diff, ideally against restored dumps.

- **Diff (default):** both connections `BEGIN TRANSACTION READ ONLY`,
  UTC session so timestamp rendering matches; live-catalog introspection
  (tables, views, columns, generated/identity flags, primary keys
  including composite); per table, counts, Supabase-only /
  PostgreSQL-only ids with timestamps, and differing rows split into
  Supabase-newer / PostgreSQL-newer / same-timestamp / no-timestamp, by
  md5 of the common non-generated columns (minus `updated_at`) computed
  inside each database. Money aggregate totals per status, per-side
  wallet-vs-ledger invariant, ids whose wallet or view counters differ,
  business-key duplicates, auth cross-checks. Id lists capped
  (`--max-ids`, default 200) with true counts always shown.
- **Apply:** `--apply` alone is a dry-run plan. Writing needs all of
  `--execute`, an explicit `--tables` allowlist drawn from the 30
  eligible tables, `--since`, `--backup-file` (exists, plausible size,
  under 24 hours old), `--freeze-confirmed` and
  `--confirm=RECONCILE-NON-MONEY`. Inserts are source-only rows created
  at/after `--since`, FK-safe order, oldest first within a table,
  `ON CONFLICT DO NOTHING` with conflict-skips counted; updates are
  `articles`/`sites` newer-wins with the timestamp guard inside the
  UPDATE. Single transaction, advisory lock, statement timeouts, no
  deletes, source connection read-only throughout.
- **Refusals are loud:** money/auth/settings/ephemeral/unknown table in
  the allowlist, column drift, missing or keyless table, identical
  source/target connection strings, stale backup — each stops the run
  with the reason and no override flag.

Known limits, stated plainly: the row hash assumes both databases render
jsonb/numeric/arrays canonically (true for stock PostgreSQL; a major
version gap is worth one sanity check on a table known to be identical,
e.g. `silos`, before believing a wall of differing rows); the freeze is
asserted by a flag, not detected; `--backup-file` proves a fresh
plausible file exists, not that it restores — the restore drill in
`docs/BACKUP_PLAN.md` is what proves that.

## 7. Money, by hand

For each money delta, the question is never "which database is newer" but
"what actually happened in the real world":

1. Payments and top-ups: check the bKash/PayPal record for the
   transaction. A payment that exists only in Supabase and really
   settled is re-entered through the normal admin/ledger path so
   `wallet_ledger` and `wallet_balance` move together — never by editing
   `wallet_balance`, and never by inserting a ledger row with a copied
   `balance_after` (that column is only meaningful in its original
   sequence). A payment that never settled is noted and left behind.
2. Orders: status is decided per order with the buyer/seller reality in
   mind, then set in the admin. Escrow-affecting transitions
   (accepted, refunded, disputed) get the owner's eyes personally.
3. Unlocks, usage charges, bonuses, coupons, referral credits,
   subscriptions, withdrawals: same pattern — real event first, normal
   application path second, direct SQL only if no application path
   exists, and then with a written note of what was done and why.
   Withdrawals deserve special care: a withdrawal marked processed in
   one database only is a question about whether money left the
   business, answered from the bKash/bank record, not from either table.
4. Finish with the invariants: every profile's `wallet_balance` equals
   its ledger sum in PostgreSQL, no negative balances, no duplicate
   provider transaction ids, coupon `redemption_count` matches its
   redemptions. The script's diff re-checks the first of these; the rest
   are five minutes of queries against the dump.

Given closed signup and 7 users, the expected size of this section in
practice is "nothing, verified". It exists so that "something" has a
procedure instead of an improvisation.

## 8. Verification

- Re-run the read-only diff inside the same freeze; archive the JSON
  report with the dumps (it contains ids and totals, not row data).
- Counts that must make sense out loud: listings by status (approved =
  the public count), profiles = better-auth users, orders by status,
  articles published. Money totals equal or every difference explained
  by a §7 decision.
- Smoke the surfaces the merge could have touched: browse/detail counts,
  a listing that was updated, blog, support tickets, short-link redirect,
  bio page, wallet page for a beta account, admin settings (signup still
  closed), first cron runs after unfreezing.
- Sequences: apply only ever inserts UUID-keyed tables, so no identity
  sequence can be left behind; if anything was fixed by hand in an
  identity-keyed table, check `setval` before unfreezing.

## 9. Rollback and sign-off

Rollback, in order of preference: (1) apply is one transaction — a
failure during it is already rolled back; (2) a bad merge discovered
after commit but inside the freeze is fixed by restoring the
`--backup-file` dump (nothing else wrote during the freeze, so nothing
else is lost); (3) a bad merge discovered days later is **not** a full
restore — that would erase real post-freeze writes — but a targeted
correction using the archived diff report, which lists exactly which ids
were inserted or updated. Supabase is never a rollback target; it is
stale by definition.

Sign-off checklist — all boxes, in order, before env removal or signup:

- [ ] Batches A–F live; no functional Supabase writer left in code or cron
- [ ] Exact cutover timestamp recorded; freeze window recorded
- [ ] Fresh dumps of both databases taken inside the freeze, sizes and
      `pg_restore --list` checked, stored encrypted outside the repo
- [ ] Final diff run and archived; unknown tables / column drift = none,
      or each one explained
- [ ] Every Supabase-only and differing non-ephemeral row has a written
      disposition (merged / PostgreSQL-wins / manual)
- [ ] Money totals equal or every difference tied to a real-world record;
      wallet-vs-ledger mismatches in PostgreSQL = 0; no duplicate
      provider transaction ids; withdrawals checked against bKash/bank
- [ ] Profiles ↔ better-auth users match; bans/suspensions verified in
      PostgreSQL; settings reviewed key by key, signup still closed
- [ ] Outreach suppressions merged or confirmed identical
- [ ] Post-merge diff clean except explicitly accepted differences;
      smoke tests passed; crons re-enabled and first runs watched
- [ ] Temporary credentials/cron entries/env files deleted; Supabase
      database password rotated
- [ ] Owner sign-off recorded with date — then, and only then, Supabase
      env removal (Batch G). Project deletion is a later, separate call.

## 10. Blockers and open questions

1. **Supabase database password** must be re-supplied by the owner via a
   secure route (§4); nothing can start without it.
2. **Exact cutover timestamp** for `--since` needs recovering from the
   2026-12-13 sync records.
3. **AdminBolt command cron/terminal availability is unverified**, as is
   whether `scripts/` ships in the deploy bundle and whether `pg_dump`
   exists on the account. Route 1 (offline dumps) needs none of these
   for the diff; apply may need one of them, or the by-hand fallback.
4. Batches A–F must all be live before the final run; a sizing diff can
   happen earlier and is recommended, because it converts this plan's
   central unknown into a number while there is still time to react.
