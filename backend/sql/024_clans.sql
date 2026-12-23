-- Этап 20: кланы. Выполнить целиком в Supabase -> SQL Editor. Можно запускать повторно.
--
--  * Клан создаёт игрок с уровнем удара не ниже community_min_level (по умолчанию 3),
--    цена создания community_price (по умолчанию 0, списание через ledger).
--  * Игрок состоит максимум в одном клане. Открытый клан — вступает любой,
--    закрытый — по заявке (её принимает глава) или по приглашению главы.
--  * Внутри клана чат и свои прогнозы: событие создаёт глава, режим только тотализатор
--    (монеты делятся между участниками, без эмиссии), фрибеты на клановые события не ставятся.
--    Ставить могут только участники — это проверяет триггер на bets, поэтому place_bet не меняется.
--  * Глава подводит итог не раньше дедлайна (отменить с возвратом можно в любой момент) —
--    через ту же admin_resolve_event, что и у админа.

create table if not exists communities (
  id            bigint generated always as identity primary key,
  name          text not null check (char_length(name) between 3 and 32),
  description   text check (description is null or char_length(description) <= 300),
  is_private    boolean not null default false,
  owner_id      bigint not null references users(id),
  members_count int not null default 1 check (members_count >= 0),
  closed        boolean not null default false,
  created_at    timestamptz not null default now()
);
create unique index if not exists communities_name_uidx on communities (lower(name)) where not closed;

-- Один игрок — один клан: user_id первичный ключ.
create table if not exists community_members (
  user_id      bigint primary key references users(id),
  community_id bigint not null references communities(id),
  role         text not null default 'member' check (role in ('owner', 'member')),
  joined_at    timestamptz not null default now()
);
create index if not exists community_members_comm_idx on community_members (community_id, joined_at);

-- Заявки игроков (kind = 'request') и приглашения главы (kind = 'invite').
create table if not exists community_requests (
  community_id bigint not null references communities(id),
  user_id      bigint not null references users(id),
  kind         text not null check (kind in ('request', 'invite')),
  created_at   timestamptz not null default now(),
  primary key (community_id, user_id)
);
create index if not exists community_requests_user_idx on community_requests (user_id);

create table if not exists community_messages (
  id           bigint generated always as identity primary key,
  community_id bigint not null references communities(id),
  user_id      bigint not null references users(id),
  text         text not null check (char_length(text) between 1 and 500),
  created_at   timestamptz not null default now()
);
create index if not exists community_messages_comm_idx on community_messages (community_id, id desc);

alter table events add column if not exists community_id bigint references communities(id);
create index if not exists events_community_idx on events (community_id) where community_id is not null;

alter table communities        enable row level security;
alter table community_members  enable row level security;
alter table community_requests enable row level security;
alter table community_messages enable row level security;

-- ---------- вступление (общая часть) ----------
-- Вызывается при заблокированной строке клана. Снимает все заявки/приглашения игрока.
create or replace function community_add_member(p_comm bigint, p_user bigint) returns void
language plpgsql security definer set search_path = public
as $$
declare
  v_count int;
begin
  select members_count into v_count from communities where id = p_comm;
  if v_count >= least(greatest(setting_num('community_max_members', 50), 2), 1000) then
    raise exception 'community_full';
  end if;
  insert into community_members (user_id, community_id) values (p_user, p_comm);
  update communities set members_count = members_count + 1 where id = p_comm;
  delete from community_requests where user_id = p_user;
end;
$$;

-- Клан, которым игрок управляет (иначе not_owner).
create or replace function community_owned(p_owner bigint) returns bigint
language plpgsql security definer set search_path = public
as $$
declare
  v_comm bigint;
begin
  select community_id into v_comm from community_members where user_id = p_owner and role = 'owner';
  if not found then raise exception 'not_owner'; end if;
  perform 1 from communities where id = v_comm for update;
  return v_comm;
end;
$$;

-- ---------- создание ----------
create or replace function community_create(p_user bigint, p_name text, p_description text, p_private boolean)
returns bigint
language plpgsql security definer set search_path = public
as $$
declare
  v_name    text := btrim(regexp_replace(coalesce(p_name, ''), '\s+', ' ', 'g'));
  v_desc    text := nullif(btrim(coalesce(p_description, '')), '');
  v_level   int;
  v_balance bigint;
  v_price   bigint := greatest(setting_num('community_price', 0), 0)::bigint;
  v_id      bigint;
begin
  if char_length(v_name) < 3 or char_length(v_name) > 32 then raise exception 'bad_name'; end if;
  if v_desc is not null and char_length(v_desc) > 300 then raise exception 'bad_description'; end if;

  select tap_level, balance into v_level, v_balance from users where id = p_user for update;
  if not found then raise exception 'user_not_found'; end if;
  if v_level < setting_num('community_min_level', 3) then raise exception 'level_too_low'; end if;
  if exists (select 1 from community_members where user_id = p_user) then raise exception 'already_member'; end if;
  if exists (select 1 from communities where lower(name) = lower(v_name) and not closed) then
    raise exception 'name_taken';
  end if;

  if v_price > 0 then
    if v_balance < v_price then raise exception 'insufficient_funds'; end if;
    v_balance := v_balance - v_price;
    update users set balance = v_balance where id = p_user;
    insert into ledger (user_id, amount, balance_after, reason) values (p_user, -v_price, v_balance, 'community_create');
  end if;

  begin
    insert into communities (name, description, is_private, owner_id)
    values (v_name, v_desc, coalesce(p_private, false), p_user) returning id into v_id;
  exception when unique_violation then
    raise exception 'name_taken';
  end;
  insert into community_members (user_id, community_id, role) values (p_user, v_id, 'owner');
  delete from community_requests where user_id = p_user;
  return v_id;
end;
$$;

-- ---------- вступить / подать заявку ----------
-- 'joined' — вступил (открытый клан или было приглашение), 'requested' — заявка отправлена главе.
create or replace function community_join(p_user bigint, p_comm bigint) returns text
language plpgsql security definer set search_path = public
as $$
declare
  v_private boolean;
  v_closed  boolean;
begin
  select is_private, closed into v_private, v_closed from communities where id = p_comm for update;
  if not found or v_closed then raise exception 'community_not_found'; end if;
  perform 1 from users where id = p_user for update;
  if exists (select 1 from community_members where user_id = p_user) then raise exception 'already_member'; end if;

  if not v_private or exists (
    select 1 from community_requests where community_id = p_comm and user_id = p_user and kind = 'invite'
  ) then
    perform community_add_member(p_comm, p_user);
    return 'joined';
  end if;

  insert into community_requests (community_id, user_id, kind) values (p_comm, p_user, 'request')
  on conflict (community_id, user_id) do nothing;
  return 'requested';
end;
$$;

-- ---------- выйти ----------
-- Глава уходит: главой становится самый давний участник. Последний участник уходит — клан закрывается
-- (если в нём нет незакрытых прогнозов).
create or replace function community_leave(p_user bigint) returns void
language plpgsql security definer set search_path = public
as $$
declare
  v_comm bigint;
  v_role text;
  v_next bigint;
begin
  select community_id, role into v_comm, v_role from community_members where user_id = p_user;
  if not found then raise exception 'not_member'; end if;
  perform 1 from communities where id = v_comm for update;

  if v_role = 'owner' then
    select user_id into v_next from community_members
    where community_id = v_comm and user_id <> p_user order by joined_at, user_id limit 1;
    if v_next is null then
      if exists (select 1 from events where community_id = v_comm and status = 'open') then
        raise exception 'has_open_events';
      end if;
      update communities set closed = true where id = v_comm;
      delete from community_requests where community_id = v_comm;
    else
      update community_members set role = 'owner' where user_id = v_next;
      update communities set owner_id = v_next where id = v_comm;
    end if;
  end if;

  delete from community_members where user_id = p_user;
  update communities set members_count = members_count - 1 where id = v_comm;
end;
$$;

-- ---------- глава: заявки, приглашения, исключение ----------
create or replace function community_decide(p_owner bigint, p_target bigint, p_accept boolean) returns void
language plpgsql security definer set search_path = public
as $$
declare
  v_comm bigint := community_owned(p_owner);
begin
  delete from community_requests where community_id = v_comm and user_id = p_target and kind = 'request';
  if not found then raise exception 'request_not_found'; end if;
  if p_accept then
    perform 1 from users where id = p_target for update;
    if exists (select 1 from community_members where user_id = p_target) then raise exception 'already_member'; end if;
    perform community_add_member(v_comm, p_target);
  end if;
end;
$$;

-- 'joined' — игрок сам просился и сразу принят; 'invited' — приглашение ждёт ответа игрока.
create or replace function community_invite(p_owner bigint, p_target bigint) returns text
language plpgsql security definer set search_path = public
as $$
declare
  v_comm bigint := community_owned(p_owner);
begin
  perform 1 from users where id = p_target for update;
  if not found then raise exception 'user_not_found'; end if;
  if exists (select 1 from community_members where user_id = p_target) then raise exception 'already_member'; end if;

  if exists (select 1 from community_requests where community_id = v_comm and user_id = p_target and kind = 'request') then
    perform community_add_member(v_comm, p_target);
    return 'joined';
  end if;
  insert into community_requests (community_id, user_id, kind) values (v_comm, p_target, 'invite')
  on conflict (community_id, user_id) do update set kind = 'invite', created_at = now();
  return 'invited';
end;
$$;

create or replace function community_kick(p_owner bigint, p_target bigint) returns void
language plpgsql security definer set search_path = public
as $$
declare
  v_comm bigint := community_owned(p_owner);
begin
  if p_target = p_owner then raise exception 'cannot_kick_self'; end if;
  delete from community_members where user_id = p_target and community_id = v_comm;
  if not found then raise exception 'not_member'; end if;
  update communities set members_count = members_count - 1 where id = v_comm;
end;
$$;

-- ---------- чат ----------
create or replace function community_post(p_user bigint, p_text text) returns bigint
language plpgsql security definer set search_path = public
as $$
declare
  v_text text := btrim(coalesce(p_text, ''));
  v_comm bigint;
  v_id   bigint;
begin
  if char_length(v_text) < 1 or char_length(v_text) > 500 then raise exception 'bad_text'; end if;
  select community_id into v_comm from community_members where user_id = p_user;
  if not found then raise exception 'not_member'; end if;
  insert into community_messages (community_id, user_id, text) values (v_comm, p_user, v_text) returning id into v_id;
  return v_id;
end;
$$;

-- ---------- прогнозы клана ----------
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
  update events set community_id = v_comm where id = v_id;
  return v_id;
end;
$$;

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
  return query select * from admin_resolve_event(p_event, p_option);
end;
$$;

-- Ставки на клановые события: только участники клана и только монетами (без фрибетов).
create or replace function bets_community_guard() returns trigger
language plpgsql security definer set search_path = public
as $$
declare
  v_comm bigint;
begin
  select community_id into v_comm from events where id = new.event_id;
  if v_comm is null then return new; end if;
  if not exists (select 1 from community_members where user_id = new.user_id and community_id = v_comm) then
    raise exception 'not_member';
  end if;
  if coalesce(new.free_amount, 0) > 0 then raise exception 'clan_free_bet'; end if;
  return new;
end;
$$;

drop trigger if exists bets_community_guard on bets;
create trigger bets_community_guard before insert or update of amount, free_amount on bets
  for each row execute function bets_community_guard();

revoke all on function community_add_member(bigint, bigint) from public, anon, authenticated;
revoke all on function community_owned(bigint) from public, anon, authenticated;
revoke all on function community_create(bigint, text, text, boolean) from public, anon, authenticated;
revoke all on function community_join(bigint, bigint) from public, anon, authenticated;
revoke all on function community_leave(bigint) from public, anon, authenticated;
revoke all on function community_decide(bigint, bigint, boolean) from public, anon, authenticated;
revoke all on function community_invite(bigint, bigint) from public, anon, authenticated;
revoke all on function community_kick(bigint, bigint) from public, anon, authenticated;
revoke all on function community_post(bigint, text) from public, anon, authenticated;
revoke all on function community_create_event(bigint, text, text, timestamptz, text[]) from public, anon, authenticated;
revoke all on function community_resolve_event(bigint, bigint, bigint) from public, anon, authenticated;
revoke all on function bets_community_guard() from public, anon, authenticated;
grant execute on function
  community_create(bigint, text, text, boolean),
  community_join(bigint, bigint),
  community_leave(bigint),
  community_decide(bigint, bigint, boolean),
  community_invite(bigint, bigint),
  community_kick(bigint, bigint),
  community_post(bigint, text),
  community_create_event(bigint, text, text, timestamptz, text[]),
  community_resolve_event(bigint, bigint, bigint)
to service_role;

notify pgrst, 'reload schema';
