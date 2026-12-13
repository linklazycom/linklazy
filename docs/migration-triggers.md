# Trigger inventory — Supabase dump (2026-12-12) → AdminBolt PG

34 triggers in dump: 32 on public tables (kept, `scripts/cutover/triggers.sql`),
2 on `auth.users` (dropped — replaced by better-auth hooks in `lib/auth/index.ts`:
profile auto-create + server-side signup gate).

| Trigger | Table | Timing/Event | Function | Category |
|---|---|---|---|---|
| on_auth_user_created | auth.users | AFTER INSERT | handle_new_user | DROP (better-auth hook) |
| trg_enforce_signup_open | auth.users | BEFORE INSERT | enforce_signup_open | DROP (better-auth gate) |
| backlinks_project_owner | public.backlinks | BEFORE INSERT OR UPDATE OF project_id, user_id | backlinks_check_project_owner | integrity/updated_at |
| bio_pages_profile_status | public.profiles | AFTER UPDATE OF is_banned, is_suspended | bio_pages_on_profile_status | integrity/updated_at |
| content_documents_project_owner | public.content_documents | BEFORE INSERT OR UPDATE OF project_id, user_id | content_documents_check_project_owner | integrity/updated_at |
| opportunities_check_project_owner_trg | public.opportunities | BEFORE INSERT OR UPDATE OF project_id, user_id | opportunities_check_project_owner | integrity/updated_at |
| outreach_contacts_enforce_suppression | public.outreach_contacts | BEFORE INSERT OR UPDATE OF status, email | outreach_contacts_enforce_suppression | integrity/updated_at |
| outreach_suppression_apply | public.outreach_suppressions | AFTER INSERT | outreach_suppression_apply | integrity/updated_at |
| pricing_plans_set_updated_at | public.pricing_plans | BEFORE UPDATE | set_pricing_plans_updated_at | integrity/updated_at |
| short_links_profile_status | public.profiles | AFTER UPDATE OF is_banned, is_suspended | short_links_on_profile_status | integrity/updated_at |
| short_links_project_owner | public.short_links | BEFORE INSERT OR UPDATE OF project_id, user_id | short_links_check_project_owner | integrity/updated_at |
| trg_articles_updated | public.articles | BEFORE UPDATE | set_updated_at | integrity/updated_at |
| trg_credit_referral | public.orders | AFTER UPDATE | credit_referral_on_order_complete | referral |
| trg_exchange_matches_updated | public.exchange_matches | BEFORE UPDATE | set_updated_at | integrity/updated_at |
| trg_notify_new_match | public.exchange_matches | AFTER INSERT | notify_new_match | notification |
| trg_notify_new_message | public.messages | AFTER INSERT | notify_new_message | notification |
| trg_notify_new_review | public.reviews | AFTER INSERT | notify_new_review | notification |
| trg_notify_order_status | public.orders | AFTER UPDATE | notify_order_status_change | notification |
| trg_orders_recompute_seller_stats | public.orders | AFTER INSERT OR UPDATE | trg_recompute_seller_stats_on_order | seller stats |
| trg_orders_updated | public.orders | BEFORE UPDATE | set_updated_at | integrity/updated_at |
| trg_payments_updated | public.payments | BEFORE UPDATE | set_updated_at | integrity/updated_at |
| trg_profiles_updated | public.profiles | BEFORE UPDATE | set_updated_at | integrity/updated_at |
| trg_protect_order_columns | public.orders | BEFORE INSERT OR UPDATE | protect_order_columns | integrity/updated_at |
| trg_protect_profile_columns | public.profiles | BEFORE UPDATE | protect_profile_columns | integrity/updated_at |
| trg_protect_site_columns | public.sites | BEFORE INSERT OR UPDATE | protect_site_columns | integrity/updated_at |
| trg_protect_site_verifications | public.site_verifications | BEFORE INSERT OR UPDATE | protect_site_verifications | integrity/updated_at |
| trg_reviews_recompute_seller_stats | public.reviews | AFTER INSERT | trg_recompute_seller_stats_on_review | seller stats |
| trg_set_referral_code | public.profiles | BEFORE INSERT | set_referral_code | referral |
| trg_site_settings_updated | public.site_settings | BEFORE UPDATE | set_updated_at | integrity/updated_at |
| trg_sites_updated | public.sites | BEFORE UPDATE | set_updated_at | integrity/updated_at |
| trg_subscriptions_updated | public.subscriptions | BEFORE UPDATE | set_updated_at | integrity/updated_at |
| trg_touch_support_ticket | public.support_ticket_messages | AFTER INSERT | touch_support_ticket | integrity/updated_at |
| wallet_bonus_track_trg | public.wallet_ledger | AFTER INSERT | wallet_bonus_track | wallet bonus |
| wallet_ledger_append_only_trg | public.wallet_ledger | BEFORE DELETE OR UPDATE | wallet_ledger_append_only | money guard |

## Notes

- **Notification** (4): order status, message, match, review → inserts into `notifications`. App code does not duplicate these; if missing, notifications silently stop.
- **Referral** (2): `trg_credit_referral` credits 50% of commission on accepted paid orders (`ON CONFLICT (order_id) DO NOTHING`, idempotent); `trg_set_referral_code` fills `referral_code` on profile insert.
- **Seller stats** (2): recompute tier/rating/delivery/response on order + review changes via `recompute_seller_stats()`.
- **Wallet bonus** (1): `wallet_bonus_track` decrements `wallet_bonuses.remaining` on debits, restores on order refunds. Money batch does not duplicate it.
- **protect_\*** (4): only act when `current_user` is Supabase `authenticated`/`anon`; app connects as `linklazy_user`, so they no-op on AdminBolt. Kept for parity; real enforcement is app-level ownership checks (Batch 7–9). `is_admin()` reads `auth.uid()` (stub returns NULL) — harmless for the same reason.
- Project-owner checks (backlinks/content/opportunities/short_links), bio/short-link profile-status, outreach suppression, support-ticket touch, `set_updated_at` (8): plain plpgsql, no Supabase dependency.
- Verify/apply: `.github/workflows/trigger-verify.yml` (mode verify|apply) using `GET ?report=triggers` on the migrate endpoint. Apply is idempotent (`CREATE OR REPLACE FUNCTION` + `DROP TRIGGER IF EXISTS`).
- Final sync runs with triggers disabled server-side (`session_replication_role=replica`) so copied rows do not re-fire notification/referral/bonus triggers.
