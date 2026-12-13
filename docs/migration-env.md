# Migration environment contract (Supabase → AdminBolt PostgreSQL)

New variables for the migration. Existing Supabase variables stay until
cutover is verified; remove them only in the cleanup batch.

| Variable | Where | Notes |
| --- | --- | --- |
| `DATABASE_URL` | AdminBolt app env | `postgresql://linklazy_user:<password>@localhost:5432/linklazy_db` — password only in the panel, never in chat/git |
| `DATABASE_POOL_MAX` | optional | Default `5` (1-core/2 GB account cap) |
| `DATABASE_SSL` | optional | `off` forces no SSL; localhost is always no-SSL |
| `BETTER_AUTH_SECRET` | AdminBolt app env | Batch 2; generate in panel, never in chat/git |
| `BETTER_AUTH_URL` | AdminBolt app env | `https://www.linklazy.com` |
| `DB_READS` | AdminBolt app env | `on` = public/dashboard reads from PG (Batches 4/6), `site_settings` reads from PG with Supabase fallback, and the notification bell polls PG every 30s with PG mark-read instead of Supabase realtime (Batch 9C); unset/off = Supabase |
| `AUTH_PG` | AdminBolt app env | `on` = better-auth login + password reset UI (Batch 5); unset/off = Supabase login. Set only at auth cutover |
| `DB_WRITES` | AdminBolt app env | `on` = money writes (wallet/orders/escrow/PPV unlock/withdrawals/top-up/usage) on PG via lib/db/money (Batch 8); unset/off = Supabase RPCs. Set only at money cutover, when PG holds live profiles/orders/payments |

GitHub Actions secrets (already used by one-off data workflows):
`NEXT_PUBLIC_SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`,
`SUPABASE_DB_PASSWORD` (pg_dump via session pooler).

Rules:
- Secrets go dashboard → panel/secret store directly. Never paste a
  secret value into chat, a commit, or a report.
- `DATABASE_URL` is server-only. Never prefix it with `NEXT_PUBLIC_`.
