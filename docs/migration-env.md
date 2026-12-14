# Environment contract — AdminBolt PostgreSQL (current, Batch G)

The migration flags (`DB_READS`, `AUTH_PG`, `DB_WRITES`) and all
Supabase/Vercel variables are removed from the code. Delete them from the
AdminBolt panel env and from GitHub Actions secrets once Batch G is live
and smoke-tested; rotate the old service-role key if that project is kept
at all. The full current name list is `.env.example`.

| Variable | Where | Notes |
| --- | --- | --- |
| `DATABASE_URL` | AdminBolt app env | PostgreSQL on localhost:5432, db `linklazy_db`, user `linklazy_user`; password only in the panel. Runtime only — the build must pass without it |
| `DATABASE_POOL_MAX` | optional | Default `5` (small account cap) |
| `DATABASE_SSL` | optional | `off` forces no SSL; localhost is always no-SSL |
| `BETTER_AUTH_SECRET` / `BETTER_AUTH_URL` | AdminBolt app env | Secret generated in the panel, never in chat/git |
| `UPLOADS_DIR` | AdminBolt app env | Persistent avatar directory a deploy never overwrites; back it up with the DB |
| `CRON_SECRET` | panel + cron jobs | Bearer token the panel crons send to `/api/cron/*` |

Rules:
- Secrets go dashboard → panel/secret store directly. Never paste a
  secret value into chat, a commit, or a report.
- `DATABASE_URL` is server-only. Never prefix it with `NEXT_PUBLIC_`.
- CI needs no secrets and no database. Deploy needs only the AdminBolt
  deploy credentials plus `NEXT_PUBLIC_SITE_URL` at build time.
