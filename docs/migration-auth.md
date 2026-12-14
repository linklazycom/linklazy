# Auth migration — Supabase Auth → better-auth (Batch 2)

> **HISTORICAL (Batch G):** better-auth is the live auth; the old provider is removed. Kept for the design decisions (UUIDs, signup gate, forced reset).

Code-only batch: `lib/auth/*` + `/api/auth/[...all]` exist, but live
login/register still use Supabase. Nothing switches until cutover
(see `docs/migration-runbook.md`).

## Design decisions

- **UUIDs preserved 1:1.** better-auth `user.id` is `uuid`
  (`advanced.database.generateId: "uuid"`), so copied Supabase
  `auth.users.id` values keep matching `profiles.id` and every FK in
  the public schema. No id remapping table needed.
- **Role/ban stay in `profiles`** (`role`, `is_banned`, `is_suspended`),
  read by `lib/auth/session.ts`. better-auth user rows hold only
  identity (name/email/verified/image).
- **Signup gate is server-side.** `databaseHooks.user.create.before`
  rejects creation unless `site_settings.signup_open = "on"` (missing
  row or DB error = closed). Direct `/api/auth/sign-up/email` calls are
  blocked while signup is closed, not just the register page. The
  owner opens signup himself at launch.
- **Profile row auto-created** in `user.create.after`
  (`onConflictDoNothing`), mirroring the old Supabase trigger.
- **Password reset** via existing Resend helper (`lib/email.ts`
  `sendEmail`); no-ops with a warning if Resend env is unset.
- Email/password only — matches current product (no OAuth/magic link).

## User data migration (cutover)

1. Create better-auth tables (`user`, `session`, `account`,
   `verification` from `lib/auth/schema.ts`) in `linklazy_db` —
   generate SQL with drizzle-kit or better-auth CLI against staging
   first; review before applying.
2. Copy users from the final Supabase dump:
   `auth.users` → `user` (id, email, `email_confirmed_at` →
   `email_verified`, `raw_user_meta_data.full_name` → `name`,
   created/updated). `profiles` rows copy as-is (ids already match).
3. **Passwords are not migrated.** Supabase bcrypt hashes are not
   imported; every beta user gets a forced password reset:
   - create `account` rows with `provider_id = 'credential'`,
     `account_id = user.id`, `password = NULL` (or omit and let the
     reset flow create it — verify on staging which better-auth
     accepts), then
   - send reset email to all migrated users at cutover
     ("we moved platforms, set a new password"), or let them use
     "Forgot password" on first login. Few beta users, so a personal
     heads-up is feasible; communication copy needs owner approval.
4. Sessions are not migrated — everyone logs in fresh after cutover.

## Cutover steps (auth slice)

1. Set `DATABASE_URL`, `BETTER_AUTH_SECRET` (generate in AdminBolt
   panel, never chat/git), `BETTER_AUTH_URL=https://www.linklazy.com`
   in AdminBolt app env.
2. Deploy build where login/register/forgot-password pages call
   better-auth client (`/api/auth/*`) instead of Supabase; middleware
   session check swaps to `getSessionUser()`.
3. Smoke test: admin login (after reset), beta user reset flow,
   signup blocked while closed (page + direct API), banned user
   rejected, role-gated admin route 403 for non-admin.
4. Only after verification: owner opens signup when ready.

## Open items

- Forgot-password UI page does not exist yet (audit P0) — build with
  the cutover UI batch, wired to better-auth reset.
- Email verification on signup: decide at launch (currently off in
  better-auth config; Supabase behaviour to confirm).
- Rate limiting / captcha on auth endpoints: better-auth defaults;
  review before public launch.
