-- Этап 21: ставки с друзьями и рейтинг честности. Выполнить целиком в Supabase -> SQL Editor. Можно запускать повторно.
-- Нужен 024_clans.sql.
--
--  * Любой игрок создаёт свой прогноз (events.creator_id): вопрос, описание, 2+ варианта, время закрытия.
--    Коэффициентов нет — открытый банк: T = все ставки, S_i = ставки на вариант i,
--    живой множитель c_i = T / S_i, выплата угадавшему = D_i × c_i с округлением ВВЕРХ до целой монеты.
--  * Ставить могут создатель и приглашённые им игроки (event_invites). Фрибеты не принимаются.
--  * Если на победивший вариант никто не ставил (S_i = 0) — всем возврат, чтобы создатель не мог
--    «затроллить» друзей. Отмена создателем — тоже возврат.
--  * Итог выбирает создатель после закрытия приёма ставок. Не выбрал за friend_bets_settle_hours
--    (по умолчанию 72 ч) — сервер отменяет прогноз с возвратом (expire_user_events).
--  * Рейтинг честности: после итога (не возврата) каждый участник, кроме создателя, один раз голосует
--    «Честно» / «Нечестно». У создателя копятся truth_settled (сколько прогнозов закрыто с итогом),
--    truth_fair и truth_unfair. Бейдж: «99% честно · 12 итогов».
--  * Прогнозы кланов (024) теперь тоже идут по этим правилам: создатель — глава клана.

alter table events add column if not exists creator_id bigint references users(id);
create index if not exists events_creator_idx on events (creator_id, status) where creator_id is not null;

create table if not exists event_invites (
  event_id   bigint not null references events(id),
  user_id    bigint not null references users(id),
  invited_at timestamptz not null default now(),
  primary key (event_id, user_id)
);
create index if not exists event_invites_user_idx on event_invites (user_id, event_id desc);

create table if not exists event_votes (
  event_id   bigint not null references events(id),
  user_id    bigint not null references users(id),
  fair       boolean not null,
  created_at timestamptz not null default now(),
  primary key (event_id, user_id)
);

alter table users add column if not exists truth_settled int not null default 0;
alter table users add column if not exists truth_fair    int not null default 0;
alter table users add column if not exists truth_unfair  int not null default 0;

alter table event_invites enable row level security;
alter table event_votes   enable row level security;

-- ---------- создание и приглашения ----------
create or replace function user_create_event(
  p_user bigint, p_title text, p_description text, p_deadline timestamptz, p_options text[]
) returns bigint
language plpgsql security definer set search_path = public
as $$
declare
  v_id bigint;
begin
  perform 1 from users where id = p_user for update;
  if not found then raise exception 'user_not_found'; end if;
  if (select count(*) from events where creator_id = p_user and community_id is null and status = 'open')
     >= least(greatest(setting_num('friend_bets_max_open', 5), 1), 100) then
    raise exception 'too_many_events';
  end if;
  if p_deadline is null or p_deadline < now() + interval '5 minutes' or p_deadline > now() + interval '30 days' then
    raise exception 'bad_deadline';
  end if;
  v_id := admin_create_event(p_title, p_description, p_deadline, p_options, 'pool', null);
  update events set creator_id = p_user where id = v_id;
  return v_id;
end;
$$;

-- 'invited' или 'already' (уже был приглашён).
create or replace function user_invite_event(p_user bigint, p_event bigint, p_target bigint) returns text
language plpgsql security definer set search_path = public
as $$
declare
  v_creator  bigint;
  v_comm     bigint;
  v_status   text;
  v_deadline timestamptz;
begin
  select creator_id, community_id, status, deadline into v_creator, v_comm, v_status, v_deadline
  from events where id = p_event for update;
  if not found or v_creator is distinct from p_user or v_comm is not null then raise exception 'not_creator'; end if;
  if v_status <> 'open' or clock_timestamp() >= v_deadline then raise exception 'event_closed'; end if;
  if p_target = p_user then raise exception 'bad_target'; end if;
  if not exists (select 1 from users where id = p_target) then raise exception 'user_not_found'; end if;
  if exists (select 1 from event_invites where event_id = p_event and user_id = p_target) then return 'already'; end if;
  if (select count(*) from event_invites where event_id = p_event) >= 200 then raise exception 'too_many_invites'; end if;
  insert into event_invites (event_id, user_id) values (p_event, p_target);
  return 'invited';
end;
$$;

-- ---------- итог ----------
-- Внутренняя: без проверки прав. p_option = null — отмена с возвратом.
create or replace function settle_user_event(p_event bigint, p_option bigint)
returns table (res_changed boolean, res_status text, res_refunded boolean, res_total bigint, res_paid bigint)
language plpgsql security definer set search_path = public
as $$
declare
  v_status    text;
  v_creator   bigint;
  v_total     bigint;
  v_win_total bigint := 0;
  v_refund    boolean;
begin
  select e.status, e.creator_id into v_status, v_creator from events e where e.id = p_event for update;
  if not found or v_creator is null then raise exception 'event_not_found'; end if;

  select coalesce(sum(b.amount), 0) into v_total from bets b where b.event_id = p_event;

  if v_status <> 'open' then
    res_changed := false; res_status := v_status; res_total := v_total;
    select e.refunded into res_refunded from events e where e.id = p_event;
    select coalesce(sum(b.payout), 0) into res_paid from bets b where b.event_id = p_event;
    return next;
    return;
  end if;

  if p_option is not null then
    if not exists (select 1 from event_options o where o.id = p_option and o.event_id = p_event) then
      raise exception 'bad_option';
    end if;
    select coalesce(sum(b.amount), 0) into v_win_total from bets b where b.event_id = p_event and b.option_id = p_option;
  end if;

  v_refund := p_option is null or v_win_total = 0;
  if v_refund then
    update bets set payout = amount where event_id = p_event;
  else
    -- D_i × T / S_i, округление вверх: дробной монеты не бывает, лишняя монета — не потеря.
    update bets set payout = ceil(amount::numeric * v_total / v_win_total)::bigint
    where event_id = p_event and option_id = p_option;
    update bets set payout = 0 where event_id = p_event and option_id <> p_option;
  end if;

  perform 1 from users u where u.id in (select b.user_id from bets b where b.event_id = p_event and b.payout > 0)
    order by u.id for update;
  with upd as (
    update users u set balance = u.balance + b.payout
    from bets b where b.event_id = p_event and b.user_id = u.id and b.payout > 0
    returning u.id as uid, b.payout as amt, u.balance as bal
  )
  insert into ledger (user_id, amount, balance_after, reason)
  select uid, amt, bal, case when v_refund then 'bet_refund' else 'bet_win' end from upd;

  update events
     set status = case when p_option is null then 'cancelled' else 'resolved' end,
         winning_option_id = p_option,
         refunded = v_refund,
         resolved_at = now()
   where id = p_event;

  if not v_refund then
    update users set truth_settled = truth_settled + 1 where id = v_creator;
  end if;

  res_changed := true;
  res_status := case when p_option is null then 'cancelled' else 'resolved' end;
  res_refunded := v_refund;
  res_total := v_total;
  select coalesce(sum(b.payout), 0) into res_paid from bets b where b.event_id = p_event;
  return next;
end;
$$;

create or replace function user_resolve_event(p_user bigint, p_event bigint, p_option bigint)
returns table (res_changed boolean, res_status text, res_refunded boolean, res_total bigint, res_paid bigint)
language plpgsql security definer set search_path = public
as $$
declare
  v_creator  bigint;
  v_comm     bigint;
  v_deadline timestamptz;
begin
  select creator_id, community_id, deadline into v_creator, v_comm, v_deadline from events where id = p_event;
  if not found or v_creator is distinct from p_user or v_comm is not null then raise exception 'not_creator'; end if;
  if p_option is not null and clock_timestamp() < v_deadline then raise exception 'event_not_finished'; end if;
  return query select * from settle_user_event(p_event, p_option);
end;
$$;

-- Прогнозы, по которым создатель не подвёл итог вовремя, — отмена с возвратом. Возвращает, сколько отменено.
create or replace function expire_user_events() returns int
language plpgsql security definer set search_path = public
as $$
declare
  v_id    bigint;
  v_count int := 0;
begin
  for v_id in
    select id from events
    where creator_id is not null and status = 'open'
      and deadline < now() - make_interval(hours => least(greatest(setting_num('friend_bets_settle_hours', 72), 1), 720)::int)
    order by id
  loop
    perform settle_user_event(v_id, null);
    v_count := v_count + 1;
  end loop;
  return v_count;
end;
$$;

-- ---------- голос честности ----------
create or replace function vote_event(p_user bigint, p_event bigint, p_fair boolean) returns void
language plpgsql security definer set search_path = public
as $$
declare
  v_creator  bigint;
  v_status   text;
  v_refunded boolean;
begin
  select creator_id, status, refunded into v_creator, v_status, v_refunded from events where id = p_event;
  if not found or v_creator is null then raise exception 'event_not_found'; end if;
  if v_status <> 'resolved' or v_refunded then raise exception 'cannot_vote'; end if;
  if v_creator = p_user then raise exception 'cannot_vote'; end if;
  if not exists (select 1 from bets where event_id = p_event and user_id = p_user) then raise exception 'cannot_vote'; end if;
  begin
    insert into event_votes (event_id, user_id, fair) values (p_event, p_user, p_fair);
  exception when unique_violation then
    raise exception 'already_voted';
  end;
  update users
     set truth_fair = truth_fair + case when p_fair then 1 else 0 end,
         truth_unfair = truth_unfair + case when p_fair then 0 else 1 end
   where id = v_creator;
end;
$$;

-- ---------- кланы: создатель прогноза — глава, итог по тем же правилам ----------
create or replace function community_create_event(
  p_owner bigint, p_title text, p_description text, p_deadline timestamptz, p_options text[]
) returns bigint
language plpgsql security definer set search_path = public
as $$
declare
  v_comm bigint := community_owned(p_owner);
  v_id   bigint;
begin
  if (select count(*) from events where community_id = v_comm and status = 'open')
     >= least(greatest(setting_num('community_max_events', 5), 1), 50) then
    raise exception 'too_many_events';
  end if;
  v_id := admin_create_event(p_title, p_description, p_deadline, p_options, 'pool', null);
  update events set community_id = v_comm, creator_id = p_owner where id = v_id;
  return v_id;
end;
$$;

-- Старые клановые прогнозы без создателя и прогнозы ушедшего главы закрывает нынешний глава —
-- он и становится создателем (рейтинг честности — ему).
update events e set creator_id = c.owner_id
from communities c where e.community_id = c.id and e.creator_id is null;

create or replace function community_resolve_event(p_owner bigint, p_event bigint, p_option bigint)
returns table (res_changed boolean, res_status text, res_refunded boolean, res_total bigint, res_paid bigint)
language plpgsql security definer set search_path = public
as $$
declare
  v_comm     bigint := community_owned(p_owner);
  v_deadline timestamptz;
begin
  select e.deadline into v_deadline from events e where e.id = p_event and e.community_id = v_comm;
  if not found then raise exception 'event_not_found'; end if;
  if p_option is not null and clock_timestamp() < v_deadline then raise exception 'event_not_finished'; end if;
  update events set creator_id = p_owner where id = p_event and creator_id is distinct from p_owner;
  return query select * from settle_user_event(p_event, p_option);
end;
$$;

-- ---------- кто может ставить ----------
create or replace function bets_community_guard() returns trigger
language plpgsql security definer set search_path = public
as $$
declare
  v_comm    bigint;
  v_creator bigint;
begin
  select community_id, creator_id into v_comm, v_creator from events where id = new.event_id;
  if v_comm is null and v_creator is null then return new; end if;  -- общие события: как раньше
  if v_comm is not null then
    if not exists (select 1 from community_members where user_id = new.user_id and community_id = v_comm) then
      raise exception 'not_member';
    end if;
  elsif new.user_id <> v_creator
     and not exists (select 1 from event_invites where event_id = new.event_id and user_id = new.user_id) then
    raise exception 'not_invited';
  end if;
  if coalesce(new.free_amount, 0) > 0 then raise exception 'clan_free_bet'; end if;
  return new;
end;
$$;

revoke all on function user_create_event(bigint, text, text, timestamptz, text[]) from public, anon, authenticated;
revoke all on function user_invite_event(bigint, bigint, bigint) from public, anon, authenticated;
revoke all on function settle_user_event(bigint, bigint) from public, anon, authenticated;
revoke all on function user_resolve_event(bigint, bigint, bigint) from public, anon, authenticated;
revoke all on function expire_user_events() from public, anon, authenticated;
revoke all on function vote_event(bigint, bigint, boolean) from public, anon, authenticated;
revoke all on function community_create_event(bigint, text, text, timestamptz, text[]) from public, anon, authenticated;
revoke all on function community_resolve_event(bigint, bigint, bigint) from public, anon, authenticated;
revoke all on function bets_community_guard() from public, anon, authenticated;
grant execute on function
  user_create_event(bigint, text, text, timestamptz, text[]),
  user_invite_event(bigint, bigint, bigint),
  user_resolve_event(bigint, bigint, bigint),
  expire_user_events(),
  vote_event(bigint, bigint, boolean),
  community_create_event(bigint, text, text, timestamptz, text[]),
  community_resolve_event(bigint, bigint, bigint)
to service_role;

notify pgrst, 'reload schema';
