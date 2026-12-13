-- Batch 10: trigger/function restore for AdminBolt PG.
-- Generated from schema-dump.sql (2026-12-12). Idempotent: safe to re-run.
-- Excluded: on_auth_user_created + trg_enforce_signup_open (on auth.users -
-- replaced by better-auth hooks in lib/auth/index.ts).
-- protect_* triggers no-op for app role linklazy_user (they only act for
-- Supabase roles authenticated/anon) - app-level ownership checks replace them.
CREATE SCHEMA IF NOT EXISTS auth;
CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT NULL::uuid $$;
SET search_path = public, auth;

CREATE OR REPLACE FUNCTION public.backlinks_check_project_owner() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$
begin
  if new.project_id is not null
     and not exists (select 1 from public.projects p where p.id = new.project_id and p.user_id = new.user_id) then
    raise exception 'project does not belong to the backlink owner' using errcode = '23514';
  end if;
  return new;
end $$;

CREATE OR REPLACE FUNCTION public.bio_pages_on_profile_status() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
declare
  v_now_off boolean := coalesce(new.is_banned, false) or coalesce(new.is_suspended, false);
  v_was_off boolean := coalesce(old.is_banned, false) or coalesce(old.is_suspended, false);
begin
  if v_now_off and not v_was_off then
    update public.bio_pages
       set disabled_reason = 'owner_banned', disabled_at = now()
     where user_id = new.id and disabled_reason is null;
  elsif v_was_off and not v_now_off then
    update public.bio_pages
       set disabled_reason = null, disabled_at = null
     where user_id = new.id and disabled_reason = 'owner_banned';
  end if;
  return new;
end;
$$;

CREATE OR REPLACE FUNCTION public.content_documents_check_project_owner() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$
begin
  if new.project_id is not null
     and not exists (select 1 from public.projects p where p.id = new.project_id and p.user_id = new.user_id) then
    raise exception 'project does not belong to the document owner' using errcode = '23514';
  end if;
  return new;
end $$;

CREATE OR REPLACE FUNCTION public.credit_referral_on_order_complete() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'public', 'pg_temp'
    AS $$
declare
  buyer_referrer uuid;
begin
  if new.status = 'accepted' and old.status is distinct from 'accepted'
     and new.order_type = 'paid' and new.commission_amount is not null then

    select referred_by into buyer_referrer from profiles where id = new.buyer_id;

    if buyer_referrer is not null then
      insert into referral_credits (referrer_id, referred_user_id, order_id, amount)
      values (buyer_referrer, new.buyer_id, new.id, round(new.commission_amount * 0.5))
      on conflict (order_id) do nothing;

      insert into notifications (user_id, type, title, body, link)
      values (
        buyer_referrer,
        'order',
        'Referral credit earned',
        '৳' || round(new.commission_amount * 0.5) || ' credited from a referral''s completed order',
        '/dashboard/referrals'
      );
    end if;
  end if;
  return new;
end;
$$;

CREATE OR REPLACE FUNCTION public.generate_referral_code() RETURNS text
    LANGUAGE plpgsql
    SET search_path TO 'public', 'pg_temp'
    AS $$
begin
  return substr(md5(gen_random_uuid()::text), 1, 8);
end;
$$;

CREATE OR REPLACE FUNCTION public.is_admin() RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$
  select exists (
    select 1 from public.profiles where id = auth.uid() and role = 'admin'
  );
$$;

CREATE OR REPLACE FUNCTION public.notify_new_match() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
declare
  recipient_id uuid;
begin
  select owner_id into recipient_id from sites where id = new.site_b_id;
  if recipient_id is not null then
    insert into notifications (user_id, type, title, body, link)
    values (recipient_id, 'match', 'New exchange proposal', 'Someone proposed a link exchange with your site', '/dashboard/matches');
  end if;
  return new;
end;
$$;

CREATE OR REPLACE FUNCTION public.notify_new_message() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
declare
  order_buyer uuid;
  order_seller uuid;
  recipient_id uuid;
begin
  select buyer_id, seller_id into order_buyer, order_seller from orders where id = new.order_id;
  recipient_id := case when new.sender_id = order_buyer then order_seller else order_buyer end;
  if recipient_id is not null then
    insert into notifications (user_id, type, title, body, link)
    values (recipient_id, 'message', 'New message', left(new.body, 100), '/dashboard/orders/' || new.order_id);
  end if;
  return new;
end;
$$;

CREATE OR REPLACE FUNCTION public.notify_new_review() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
begin
  insert into notifications (user_id, type, title, body, link)
  values (new.reviewee_id, 'review', 'You received a review', new.rating || ' star review on a completed order', '/dashboard/orders/' || new.order_id);
  return new;
end;
$$;

CREATE OR REPLACE FUNCTION public.notify_order_status_change() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
begin
  if new.status is distinct from old.status then
    insert into notifications (user_id, type, title, body, link)
    values
      (new.buyer_id, 'order', 'Order update', 'Your order status changed to ' || new.status, '/dashboard/orders/' || new.id),
      (new.seller_id, 'order', 'Order update', 'Order status changed to ' || new.status, '/dashboard/orders/' || new.id);
  end if;
  return new;
end;
$$;

CREATE OR REPLACE FUNCTION public.opportunities_check_project_owner() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$
begin
  if not exists (select 1 from public.projects p where p.id = new.project_id and p.user_id = new.user_id) then
    raise exception 'project does not belong to the opportunity owner' using errcode = '23514';
  end if;
  return new;
end $$;

CREATE OR REPLACE FUNCTION public.outreach_contacts_enforce_suppression() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$
declare r text;
begin
  if new.status in ('active','held') then
    select s.reason into r from public.outreach_suppressions s where s.email = new.email;
    if r is not null then
      new.status := public.outreach_suppression_status(r);
      new.hold_reason := null;
      new.status_changed_at := now();
    end if;
  end if;
  return new;
end $$;

CREATE OR REPLACE FUNCTION public.outreach_suppression_apply() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$
begin
  update public.outreach_contacts
     set status = public.outreach_suppression_status(new.reason), hold_reason = null, status_changed_at = now(), updated_at = now()
   where email = new.email and status in ('active','held');
  return new;
end $$;

CREATE OR REPLACE FUNCTION public.protect_order_columns() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'public', 'pg_temp'
    AS $$
declare
  v_uid uuid := auth.uid();
  v_delivering boolean;
begin
  if current_user not in ('authenticated', 'anon') then
    return new;
  end if;
  if public.is_admin() then
    return new;
  end if;

  ---------------------------------------------------------------- INSERT
  if tg_op = 'INSERT' then
    if new.seller_id = new.buyer_id then
      raise exception 'You cannot place an order with yourself.' using errcode = '42501';
    end if;

    new.commission_amount := null;
    new.commission_rate := null;
    new.proof_url := null;
    new.proof_screenshot_url := null;
    new.delivered_at := null;
    new.accepted_at := null;
    new.last_link_check_at := null;
    new.last_link_check_ok := null;
    new.archive_url := null;

    if new.order_type::text = 'paid' then
      new.status := 'pending_payment';
    elsif new.status::text not in ('pending_seller_acceptance', 'in_progress', 'awaiting_seller_site') then
      new.status := 'pending_seller_acceptance';
    end if;
    return new;
  end if;

  ---------------------------------------------------------------- UPDATE
  -- never changeable from a client session
  if new.order_type      is distinct from old.order_type
  or new.buyer_id        is distinct from old.buyer_id
  or new.seller_id       is distinct from old.seller_id
  or new.site_id         is distinct from old.site_id
  or new.buyer_site_id   is distinct from old.buyer_site_id
  or new.slot_id         is distinct from old.slot_id
  or new.price_amount    is distinct from old.price_amount
  or new.price_currency  is distinct from old.price_currency
  or new.commission_amount is distinct from old.commission_amount
  or new.commission_rate is distinct from old.commission_rate
  or new.deadline_at     is distinct from old.deadline_at
  or new.accepted_at     is distinct from old.accepted_at
  or new.archive_url     is distinct from old.archive_url
  or new.created_at      is distinct from old.created_at
  then
    raise exception 'These order fields can only be changed by the system or an admin.'
      using errcode = '42501';
  end if;

  v_delivering := new.status::text = 'delivered'
                  and old.status::text in ('awaiting_seller_site', 'in_progress')
                  and v_uid = old.seller_id;

  -- delivery proof fields: only as part of the seller's delivery step
  if (new.proof_url            is distinct from old.proof_url
   or new.proof_screenshot_url is distinct from old.proof_screenshot_url
   or new.delivered_at         is distinct from old.delivered_at
   or new.last_link_check_at   is distinct from old.last_link_check_at
   or new.last_link_check_ok   is distinct from old.last_link_check_ok)
     and not v_delivering then
    raise exception 'Delivery details can only be set when delivering an order.'
      using errcode = '42501';
  end if;

  -- status transitions
  if new.status is distinct from old.status then
    if old.status::text in ('accepted', 'cancelled', 'refunded') then
      raise exception 'This order is already closed.' using errcode = '42501';

    elsif old.status::text = 'pending_seller_acceptance'
          and new.status::text = 'in_progress'
          and v_uid = old.seller_id then
      null;

    elsif v_delivering then
      null;

    elsif new.status::text = 'disputed'
          and old.status::text <> 'disputed'
          and v_uid in (old.buyer_id, old.seller_id) then
      null;

    elsif new.status::text = 'accepted'
          and old.status::text = 'delivered'
          and v_uid = old.buyer_id
          and old.order_type::text <> 'paid' then
      null;

    else
      raise exception 'This status change is not allowed.' using errcode = '42501';
    end if;
  end if;

  return new;
end;
$$;

CREATE OR REPLACE FUNCTION public.protect_profile_columns() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'public', 'pg_temp'
    AS $$
begin
  if current_user not in ('authenticated', 'anon') then
    return new;
  end if;

  if public.is_admin() then
    return new;
  end if;

  if new.wallet_balance      is distinct from old.wallet_balance
  or new.is_verified_seller  is distinct from old.is_verified_seller
  or new.seller_tier         is distinct from old.seller_tier
  or new.response_rate       is distinct from old.response_rate
  or new.avg_delivery_hours  is distinct from old.avg_delivery_hours
  or new.completion_rate     is distinct from old.completion_rate
  or new.avg_response_hours  is distinct from old.avg_response_hours
  or new.dispute_rate        is distinct from old.dispute_rate
  or new.completed_order_count is distinct from old.completed_order_count
  or new.metrics_updated_at  is distinct from old.metrics_updated_at
  or new.is_suspended        is distinct from old.is_suspended
  or new.is_flagged          is distinct from old.is_flagged
  or new.flag_reason         is distinct from old.flag_reason
  or new.flagged_at          is distinct from old.flagged_at
  or new.flagged_by          is distinct from old.flagged_by
  or new.is_banned           is distinct from old.is_banned
  or new.banned_at           is distinct from old.banned_at
  or new.banned_reason       is distinct from old.banned_reason
  or new.banned_by           is distinct from old.banned_by
  or new.buyer_plan          is distinct from old.buyer_plan
  or new.buyer_plan_renews_at is distinct from old.buyer_plan_renews_at
  or new.buyer_views_quota   is distinct from old.buyer_views_quota
  or new.buyer_views_used    is distinct from old.buyer_views_used
  or new.seller_plan         is distinct from old.seller_plan
  or new.referral_code       is distinct from old.referral_code
  or new.created_at          is distinct from old.created_at
  then
    raise exception 'This profile field can only be changed by an admin or the system.'
      using errcode = '42501';
  end if;

  -- role: only buyer / seller / both, and never leaving or entering 'admin'
  if new.role is distinct from old.role then
    if old.role::text = 'admin' or new.role::text not in ('buyer', 'seller', 'both') then
      raise exception 'Role change not allowed.' using errcode = '42501';
    end if;
  end if;

  -- referred_by: set once, never to yourself
  if new.referred_by is distinct from old.referred_by then
    if old.referred_by is not null or new.referred_by = new.id then
      raise exception 'Referral cannot be changed.' using errcode = '42501';
    end if;
  end if;

  return new;
end;
$$;

CREATE OR REPLACE FUNCTION public.protect_site_columns() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'public', 'pg_temp'
    AS $$
begin
  if current_user not in ('authenticated', 'anon') then
    return new;
  end if;
  if public.is_admin() then
    return new;
  end if;

  if tg_op = 'INSERT' then
    new.status := 'pending';
    new.dr_verified := null;
    new.dr_verified_at := null;
    new.dr_check_status := 'pending';
    new.is_featured := false;
    new.admin_notes := null;
    new.rejection_reason := null;
    return new;
  end if;

  if new.status          is distinct from old.status
  or new.dr_verified     is distinct from old.dr_verified
  or new.dr_verified_at  is distinct from old.dr_verified_at
  or new.dr_check_status is distinct from old.dr_check_status
  or new.is_featured     is distinct from old.is_featured
  or new.admin_notes     is distinct from old.admin_notes
  or new.rejection_reason is distinct from old.rejection_reason
  or new.owner_id        is distinct from old.owner_id
  then
    raise exception 'These site fields can only be changed by an admin or the system.'
      using errcode = '42501';
  end if;

  return new;
end;
$$;

CREATE OR REPLACE FUNCTION public.protect_site_verifications() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'public', 'pg_temp'
    AS $$
begin
  if current_user not in ('authenticated', 'anon') then
    return new;
  end if;
  if public.is_admin() then
    return new;
  end if;

  if tg_op = 'INSERT' then
    new.status := 'pending';
    new.verified_at := null;
    new.last_checked_at := null;
    return new;
  end if;

  if new.status          is distinct from old.status
  or new.verified_at     is distinct from old.verified_at
  or new.last_checked_at is distinct from old.last_checked_at
  or new.token           is distinct from old.token
  or new.site_id         is distinct from old.site_id
  or new.method          is distinct from old.method
  then
    raise exception 'Verification can only be updated by the system.'
      using errcode = '42501';
  end if;

  return new;
end;
$$;

CREATE OR REPLACE FUNCTION public.recompute_seller_stats(p_seller_id uuid) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$
declare
  v_completed_count int;
  v_avg_rating numeric(3,2);
  v_avg_delivery_hours numeric(6,2);
  v_response_rate numeric(5,2);
  v_tier text;
begin
  -- Completed (accepted) orders for this seller
  select count(*) into v_completed_count
  from public.orders
  where seller_id = p_seller_id and status = 'accepted';

  -- Average rating this seller has received
  select avg(r.rating) into v_avg_rating
  from public.reviews r
  join public.orders o on o.id = r.order_id
  where r.reviewee_id = p_seller_id;

  -- Average time between order creation and delivery, for accepted orders
  select avg(extract(epoch from (o.delivered_at - o.created_at)) / 3600)
    into v_avg_delivery_hours
  from public.orders o
  where o.seller_id = p_seller_id and o.delivered_at is not null;

  -- Response rate: share of orders that reached delivered/accepted vs
  -- total non-cancelled orders assigned to this seller
  select case when count(*) filter (where status not in ('cancelled')) = 0 then null
    else round(
      100.0 * count(*) filter (where status in ('delivered', 'accepted')) /
      count(*) filter (where status not in ('cancelled')), 2
    ) end
  into v_response_rate
  from public.orders
  where seller_id = p_seller_id;

  -- Tier thresholds: tune these as the marketplace grows
  v_tier := case
    when v_completed_count >= 50 and coalesce(v_avg_rating, 0) >= 4.5 then 'gold'
    when v_completed_count >= 15 and coalesce(v_avg_rating, 0) >= 4.0 then 'silver'
    when v_completed_count >= 3 and coalesce(v_avg_rating, 0) >= 3.5 then 'bronze'
    else 'unranked'
  end;

  update public.profiles
  set
    seller_tier = v_tier,
    response_rate = v_response_rate,
    avg_delivery_hours = v_avg_delivery_hours
  where id = p_seller_id;
end;
$$;

CREATE OR REPLACE FUNCTION public.set_pricing_plans_updated_at() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'public', 'pg_temp'
    AS $$
begin
  new.updated_at = now();
  return new;
end;
$$;

CREATE OR REPLACE FUNCTION public.set_referral_code() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'public', 'pg_temp'
    AS $$
begin
  if new.referral_code is null then
    new.referral_code := generate_referral_code();
  end if;
  return new;
end;
$$;

CREATE OR REPLACE FUNCTION public.set_updated_at() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'public', 'pg_temp'
    AS $$
begin
  new.updated_at = now();
  return new;
end;
$$;

CREATE OR REPLACE FUNCTION public.short_links_check_project_owner() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$
begin
  if new.project_id is not null
     and not exists (select 1 from public.projects p where p.id = new.project_id and p.user_id = new.user_id) then
    raise exception 'project does not belong to the link owner' using errcode = '23514';
  end if;
  return new;
end $$;

CREATE OR REPLACE FUNCTION public.short_links_on_profile_status() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
declare
  v_now_off boolean := coalesce(new.is_banned, false) or coalesce(new.is_suspended, false);
  v_was_off boolean := coalesce(old.is_banned, false) or coalesce(old.is_suspended, false);
begin
  if v_now_off and not v_was_off then
    update public.short_links
       set disabled_reason = 'owner_banned', disabled_at = now()
     where user_id = new.id and disabled_reason is null;
  elsif v_was_off and not v_now_off then
    update public.short_links
       set disabled_reason = null, disabled_at = null
     where user_id = new.id and disabled_reason = 'owner_banned';
  end if;
  return new;
end;
$$;

CREATE OR REPLACE FUNCTION public.touch_support_ticket() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'public', 'pg_temp'
    AS $$
begin
  update support_tickets set updated_at = now() where id = new.ticket_id;
  return new;
end;
$$;

CREATE OR REPLACE FUNCTION public.trg_recompute_seller_stats_on_order() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'public', 'pg_temp'
    AS $$
begin
  if (tg_op = 'UPDATE' and new.status is distinct from old.status)
     or tg_op = 'INSERT' then
    perform public.recompute_seller_stats(new.seller_id);
  end if;
  return new;
end;
$$;

CREATE OR REPLACE FUNCTION public.trg_recompute_seller_stats_on_review() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'public', 'pg_temp'
    AS $$
begin
  perform public.recompute_seller_stats(new.reviewee_id);
  return new;
end;
$$;

CREATE OR REPLACE FUNCTION public.wallet_bonus_track() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$
declare
  need numeric;
  take numeric;
  r record;
begin
  begin
    if new.user_id is null then
      return new;
    end if;

    if new.amount < 0
       and new.type::text <> 'withdrawal'
       and coalesce(new.notes, '') not like '[bonus-clawback]%' then
      need := -new.amount;
      for r in
        select id, remaining from public.wallet_bonuses
         where user_id = new.user_id and status = 'granted' and remaining > 0
         order by created_at
         for update
      loop
        exit when need <= 0;
        take := least(r.remaining, need);
        update public.wallet_bonuses set remaining = remaining - take where id = r.id;
        need := need - take;
      end loop;

    elsif new.amount > 0
          and new.type::text = 'order_refund'
          and new.related_site_id is not null then
      need := new.amount;
      for r in
        select id, bonus_amount, remaining from public.wallet_bonuses
         where user_id = new.user_id and status = 'granted' and remaining < bonus_amount
         order by created_at
         for update
      loop
        exit when need <= 0;
        take := least(r.bonus_amount - r.remaining, need);
        update public.wallet_bonuses set remaining = remaining + take where id = r.id;
        need := need - take;
      end loop;
    end if;
  exception when others then
    -- never block the wallet
    null;
  end;
  return new;
end;
$$;

CREATE OR REPLACE FUNCTION public.wallet_ledger_append_only() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
begin
  if tg_op = 'UPDATE' then
    if new.amount is distinct from old.amount
       or new.type::text is distinct from old.type::text
       or new.balance_after is distinct from old.balance_after
       or new.created_at is distinct from old.created_at
       or (new.user_id is distinct from old.user_id and new.user_id is not null) then
      raise exception 'wallet_ledger rows cannot be changed' using errcode = '42501';
    end if;
    return new;
  end if;

  -- DELETE: only allowed when the owner profile is already gone (account deletion cascade)
  if exists (select 1 from public.profiles p where p.id = old.user_id) then
    raise exception 'wallet_ledger rows cannot be deleted' using errcode = '42501';
  end if;
  return old;
end;
$$;

DROP TRIGGER IF EXISTS backlinks_project_owner ON public.backlinks;
CREATE TRIGGER backlinks_project_owner BEFORE INSERT OR UPDATE OF project_id, user_id ON public.backlinks FOR EACH ROW EXECUTE FUNCTION public.backlinks_check_project_owner();
DROP TRIGGER IF EXISTS bio_pages_profile_status ON public.profiles;
CREATE TRIGGER bio_pages_profile_status AFTER UPDATE OF is_banned, is_suspended ON public.profiles FOR EACH ROW EXECUTE FUNCTION public.bio_pages_on_profile_status();
DROP TRIGGER IF EXISTS content_documents_project_owner ON public.content_documents;
CREATE TRIGGER content_documents_project_owner BEFORE INSERT OR UPDATE OF project_id, user_id ON public.content_documents FOR EACH ROW EXECUTE FUNCTION public.content_documents_check_project_owner();
DROP TRIGGER IF EXISTS opportunities_check_project_owner_trg ON public.opportunities;
CREATE TRIGGER opportunities_check_project_owner_trg BEFORE INSERT OR UPDATE OF project_id, user_id ON public.opportunities FOR EACH ROW EXECUTE FUNCTION public.opportunities_check_project_owner();
DROP TRIGGER IF EXISTS outreach_contacts_enforce_suppression ON public.outreach_contacts;
CREATE TRIGGER outreach_contacts_enforce_suppression BEFORE INSERT OR UPDATE OF status, email ON public.outreach_contacts FOR EACH ROW EXECUTE FUNCTION public.outreach_contacts_enforce_suppression();
DROP TRIGGER IF EXISTS outreach_suppression_apply ON public.outreach_suppressions;
CREATE TRIGGER outreach_suppression_apply AFTER INSERT ON public.outreach_suppressions FOR EACH ROW EXECUTE FUNCTION public.outreach_suppression_apply();
DROP TRIGGER IF EXISTS pricing_plans_set_updated_at ON public.pricing_plans;
CREATE TRIGGER pricing_plans_set_updated_at BEFORE UPDATE ON public.pricing_plans FOR EACH ROW EXECUTE FUNCTION public.set_pricing_plans_updated_at();
DROP TRIGGER IF EXISTS short_links_profile_status ON public.profiles;
CREATE TRIGGER short_links_profile_status AFTER UPDATE OF is_banned, is_suspended ON public.profiles FOR EACH ROW EXECUTE FUNCTION public.short_links_on_profile_status();
DROP TRIGGER IF EXISTS short_links_project_owner ON public.short_links;
CREATE TRIGGER short_links_project_owner BEFORE INSERT OR UPDATE OF project_id, user_id ON public.short_links FOR EACH ROW EXECUTE FUNCTION public.short_links_check_project_owner();
DROP TRIGGER IF EXISTS trg_articles_updated ON public.articles;
CREATE TRIGGER trg_articles_updated BEFORE UPDATE ON public.articles FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
DROP TRIGGER IF EXISTS trg_credit_referral ON public.orders;
CREATE TRIGGER trg_credit_referral AFTER UPDATE ON public.orders FOR EACH ROW EXECUTE FUNCTION public.credit_referral_on_order_complete();
DROP TRIGGER IF EXISTS trg_exchange_matches_updated ON public.exchange_matches;
CREATE TRIGGER trg_exchange_matches_updated BEFORE UPDATE ON public.exchange_matches FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
DROP TRIGGER IF EXISTS trg_notify_new_match ON public.exchange_matches;
CREATE TRIGGER trg_notify_new_match AFTER INSERT ON public.exchange_matches FOR EACH ROW EXECUTE FUNCTION public.notify_new_match();
DROP TRIGGER IF EXISTS trg_notify_new_message ON public.messages;
CREATE TRIGGER trg_notify_new_message AFTER INSERT ON public.messages FOR EACH ROW EXECUTE FUNCTION public.notify_new_message();
DROP TRIGGER IF EXISTS trg_notify_new_review ON public.reviews;
CREATE TRIGGER trg_notify_new_review AFTER INSERT ON public.reviews FOR EACH ROW EXECUTE FUNCTION public.notify_new_review();
DROP TRIGGER IF EXISTS trg_notify_order_status ON public.orders;
CREATE TRIGGER trg_notify_order_status AFTER UPDATE ON public.orders FOR EACH ROW EXECUTE FUNCTION public.notify_order_status_change();
DROP TRIGGER IF EXISTS trg_orders_recompute_seller_stats ON public.orders;
CREATE TRIGGER trg_orders_recompute_seller_stats AFTER INSERT OR UPDATE ON public.orders FOR EACH ROW EXECUTE FUNCTION public.trg_recompute_seller_stats_on_order();
DROP TRIGGER IF EXISTS trg_orders_updated ON public.orders;
CREATE TRIGGER trg_orders_updated BEFORE UPDATE ON public.orders FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
DROP TRIGGER IF EXISTS trg_payments_updated ON public.payments;
CREATE TRIGGER trg_payments_updated BEFORE UPDATE ON public.payments FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
DROP TRIGGER IF EXISTS trg_profiles_updated ON public.profiles;
CREATE TRIGGER trg_profiles_updated BEFORE UPDATE ON public.profiles FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
DROP TRIGGER IF EXISTS trg_protect_order_columns ON public.orders;
CREATE TRIGGER trg_protect_order_columns BEFORE INSERT OR UPDATE ON public.orders FOR EACH ROW EXECUTE FUNCTION public.protect_order_columns();
DROP TRIGGER IF EXISTS trg_protect_profile_columns ON public.profiles;
CREATE TRIGGER trg_protect_profile_columns BEFORE UPDATE ON public.profiles FOR EACH ROW EXECUTE FUNCTION public.protect_profile_columns();
DROP TRIGGER IF EXISTS trg_protect_site_columns ON public.sites;
CREATE TRIGGER trg_protect_site_columns BEFORE INSERT OR UPDATE ON public.sites FOR EACH ROW EXECUTE FUNCTION public.protect_site_columns();
DROP TRIGGER IF EXISTS trg_protect_site_verifications ON public.site_verifications;
CREATE TRIGGER trg_protect_site_verifications BEFORE INSERT OR UPDATE ON public.site_verifications FOR EACH ROW EXECUTE FUNCTION public.protect_site_verifications();
DROP TRIGGER IF EXISTS trg_reviews_recompute_seller_stats ON public.reviews;
CREATE TRIGGER trg_reviews_recompute_seller_stats AFTER INSERT ON public.reviews FOR EACH ROW EXECUTE FUNCTION public.trg_recompute_seller_stats_on_review();
DROP TRIGGER IF EXISTS trg_set_referral_code ON public.profiles;
CREATE TRIGGER trg_set_referral_code BEFORE INSERT ON public.profiles FOR EACH ROW EXECUTE FUNCTION public.set_referral_code();
DROP TRIGGER IF EXISTS trg_site_settings_updated ON public.site_settings;
CREATE TRIGGER trg_site_settings_updated BEFORE UPDATE ON public.site_settings FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
DROP TRIGGER IF EXISTS trg_sites_updated ON public.sites;
CREATE TRIGGER trg_sites_updated BEFORE UPDATE ON public.sites FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
DROP TRIGGER IF EXISTS trg_subscriptions_updated ON public.subscriptions;
CREATE TRIGGER trg_subscriptions_updated BEFORE UPDATE ON public.subscriptions FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
DROP TRIGGER IF EXISTS trg_touch_support_ticket ON public.support_ticket_messages;
CREATE TRIGGER trg_touch_support_ticket AFTER INSERT ON public.support_ticket_messages FOR EACH ROW EXECUTE FUNCTION public.touch_support_ticket();
DROP TRIGGER IF EXISTS wallet_bonus_track_trg ON public.wallet_ledger;
CREATE TRIGGER wallet_bonus_track_trg AFTER INSERT ON public.wallet_ledger FOR EACH ROW EXECUTE FUNCTION public.wallet_bonus_track();
DROP TRIGGER IF EXISTS wallet_ledger_append_only_trg ON public.wallet_ledger;
CREATE TRIGGER wallet_ledger_append_only_trg BEFORE DELETE OR UPDATE ON public.wallet_ledger FOR EACH ROW EXECUTE FUNCTION public.wallet_ledger_append_only();
