-- Этап 23: «Пельменный сезон» (боевой пропуск). Выполнить целиком в Supabase -> SQL Editor.
--
--  * Сезон длится pass_days дней и открывается сам, когда предыдущий закончился (pass_on = 1).
--  * Каждый день (по UTC) игрок получает три заказа от посетителей. Прогресс считается по уже
--    существующим журналам (ledger, spins, streaks), отдельно его никто не накручивает.
--  * За отданный заказ — «пар», за все три — ещё pass_bonus_xp. pass_level_xp пара = 1 уровень.
--  * На каждом уровне две награды: обычная и «со сметаной» (сметана покупается за монеты на сезон,
--    награды за уже пройденные уровни открываются сразу).
--  * Каждый 5-й уровень — «счастливый пельмень»: из трёх пельменей игрок выбирает один. Начинки
--    раскладывает сервер случайно в момент выбора, поэтому подсмотреть их нельзя.
--  * Незабранные награды сгорают вместе с сезоном.

create table if not exists pass_seasons (
  id        bigint generated always as identity primary key,
  name      text not null,
  starts_at timestamptz not null default now(),
  ends_at   timestamptz not null,
  check (ends_at > starts_at)
);
create table if not exists pass_progress (
  season_id bigint not null references pass_seasons(id),
  user_id   bigint not null references users(id),
  xp        int not null default 0 check (xp >= 0),
  premium   boolean not null default false,
  primary key (season_id, user_id)
);
create table if not exists pass_claims (
  season_id  bigint not null references pass_seasons(id),
  user_id    bigint not null references users(id),
  level      int  not null check (level > 0),
  lane       text not null check (lane in ('free', 'premium')),
  reward     jsonb not null,
  created_at timestamptz not null default now(),
  primary key (season_id, user_id, level, lane)       -- награду нельзя забрать дважды
);
create table if not exists pass_orders (
  user_id bigint not null references users(id),
  day     date   not null,
  kind    text   not null check (kind in ('tap', 'spin', 'bank', 'streak', 'bet', 'location')),
  target  bigint not null check (target > 0),
  xp      int    not null check (xp >= 0),
  done    boolean not null default false,
  primary key (user_id, day, kind)
);
alter table pass_seasons  enable row level security;
alter table pass_progress enable row level security;
alter table pass_claims   enable row level security;
alter table pass_orders   enable row level security;

create or replace function pass_level_xp() returns int language sql stable as $$
  select greatest(setting_num('pass_level_xp', 120), 1)::int $$;
create or replace function pass_price() returns bigint language sql stable as $$
  select greatest(setting_num('pass_price', 25000), 0)::bigint $$;
create or replace function pass_day() returns date language sql stable as $$
  select (clock_timestamp() at time zone 'utc')::date $$;

create or replace function pass_scale(p_reward jsonb, p_mult numeric) returns jsonb language sql immutable as $$
  select case when p_reward ? 'coins'
    then jsonb_set(p_reward, '{coins}', to_jsonb(floor((p_reward ->> 'coins')::numeric * p_mult)::bigint))
    else p_reward end $$;

-- Награды 30 уровней: [обычная, со сметаной]. lucky — счастливый пельмень.
-- Монеты умножаются на pass_reward_pct %.
create or replace function pass_rewards() returns jsonb language sql stable set search_path = public as $$
  with src(list) as (select '[
    [{"coins":500},{"coins":1500}],   [{"spins":1},{"spins":2}],    [{"coins":700},{"steals":1}],
    [{"boost":15},{"coins":2000}],    [{"lucky":1},{"boost":60}],   [{"coins":800},{"spins":2}],
    [{"steals":1},{"coins":2500}],    [{"coins":1000},{"vip":24}],  [{"spins":1},{"steals":2}],
    [{"lucky":2},{"coins":3000}],     [{"coins":1200},{"boost":60}],[{"boost":30},{"spins":3}],
    [{"coins":1400},{"coins":3500}],  [{"spins":2},{"steals":2}],   [{"lucky":3},{"vip":48}],
    [{"coins":1600},{"coins":4000}],  [{"steals":1},{"spins":3}],   [{"coins":1800},{"boost":90}],
    [{"boost":30},{"coins":4500}],    [{"lucky":4},{"steals":3}],   [{"coins":2000},{"spins":4}],
    [{"spins":2},{"coins":5000}],     [{"coins":2300},{"vip":72}],  [{"steals":2},{"coins":5500}],
    [{"lucky":5},{"boost":120}],      [{"coins":2600},{"spins":5}], [{"boost":60},{"coins":6000}],
    [{"coins":3000},{"steals":4}],    [{"spins":3},{"coins":8000}], [{"lucky":6},{"coins":15000,"vip":168}]
  ]'::jsonb),
  k as (select greatest(setting_num('pass_reward_pct', 100), 0) / 100 as mult)
  select jsonb_agg(jsonb_build_object('level', n, 'free', pass_scale(l -> 0, mult), 'premium', pass_scale(l -> 1, mult)) order by n)
  from src, k, jsonb_array_elements(list) with ordinality as t(l, n)
$$;

-- Начинки счастливого пельменя: монета, лаврушка (спины), перец (буст «жар»).
create or replace function pass_fillings(p_tier int) returns jsonb language sql stable set search_path = public as $$
  select jsonb_build_array(
    pass_scale(jsonb_build_object('filling', 'coin', 'coins', 1500 * p_tier),
               greatest(setting_num('pass_reward_pct', 100), 0) / 100),
    jsonb_build_object('filling', 'bay', 'spins', 1 + p_tier),
    jsonb_build_object('filling', 'pepper', 'boost', 30 + 15 * p_tier))
$$;

-- Текущий сезон. Если предыдущий закончился, а пропуск включён, открывает следующий.
create or replace function pass_season() returns pass_seasons
language plpgsql security definer set search_path = public as $$
declare
  v_now timestamptz := clock_timestamp();
  v_s   pass_seasons;
begin
  if setting_num('pass_on', 1) < 1 then return null; end if;
  select * into v_s from pass_seasons where starts_at <= v_now and ends_at > v_now order by id desc limit 1;
  if found then return v_s; end if;

  perform pg_advisory_xact_lock(727001);   -- два первых игрока не откроют два сезона
  select * into v_s from pass_seasons where starts_at <= clock_timestamp() and ends_at > clock_timestamp()
  order by id desc limit 1;
  if found then return v_s; end if;

  insert into pass_seasons (name, starts_at, ends_at)
  values (
    case extract(month from v_now)::int
      when 12 then 'Зимняя варка' when 1 then 'Зимняя варка' when 2 then 'Зимняя варка'
      when 3 then 'Весенняя лепка' when 4 then 'Весенняя лепка' when 5 then 'Весенняя лепка'
      when 6 then 'Дачный котёл' when 7 then 'Дачный котёл' when 8 then 'Дачный котёл'
      else 'Осенняя начинка' end,
    v_now,
    ((pass_day() + greatest(setting_num('pass_days', 28), 1)::int)::timestamp at time zone 'utc'))
  returning * into v_s;
  return v_s;
end;
$$;

-- Сколько по заказу уже сделано сегодня.
create or replace function pass_order_progress(p_user bigint, p_day date, p_kind text) returns bigint
language sql stable security definer set search_path = public as $$
  select case p_kind
    when 'spin' then (select count(*) from spins s where s.user_id = p_user and s.spin_day = p_day)
    when 'streak' then (select count(*) from streaks s where s.user_id = p_user and s.last_claim = p_day)
    else (
      select case p_kind when 'tap' then coalesce(sum(l.amount), 0)
                         when 'bank' then coalesce(-sum(l.amount), 0)
                         else count(*) end
      from ledger l
      where l.user_id = p_user
        and l.created_at >= p_day::timestamp at time zone 'utc'
        and l.reason = case p_kind when 'tap' then 'tap' when 'bank' then 'bank_deposit'
                                   when 'bet' then 'bet' else 'location_income' end)
  end::bigint
$$;

-- Состояние пропуска. Заодно выдаёт заказы на сегодня (один раз в день).
-- p_bets — включены ли прогнозы: иначе заказ на ставку не выдаётся.
create or replace function pass_state(p_user bigint, p_bets boolean default true) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_s     pass_seasons;
  v_day   date := pass_day();
  v_level int;
  v_bal   bigint;
  v_power bigint;
  v_p     pass_progress;
  v_rew   jsonb := pass_rewards();
begin
  v_s := pass_season();
  if v_s.id is null then return null; end if;
  select u.tap_level, u.balance into v_level, v_bal from users u where u.id = p_user;
  if not found then raise exception 'user_not_found'; end if;

  if not exists (select 1 from pass_orders o where o.user_id = p_user and o.day = v_day) then
    perform 1 from users where id = p_user for update;   -- параллельный запрос подождёт и увидит готовые заказы
    if not exists (select 1 from pass_orders o where o.user_id = p_user and o.day = v_day) then
      v_power := tap_power(v_level);
      insert into pass_orders (user_id, day, kind, target, xp)
      values (p_user, v_day, 'tap', greatest(setting_num('pass_order_taps', 600), 1)::bigint * v_power,
              greatest(setting_num('pass_tap_xp', 60), 0)::int);
      insert into pass_orders (user_id, day, kind, target, xp)
      select p_user, v_day, k.kind, k.target, greatest(setting_num('pass_order_xp', 40), 0)::int
      from (values ('spin', 1::bigint), ('streak', 1), ('bank', 300 * v_power), ('bet', 1), ('location', 1)) as k(kind, target)
      where (k.kind <> 'bet' or p_bets)
        and (k.kind <> 'location' or exists (select 1 from user_locations l where l.user_id = p_user))
      order by md5(p_user::text || v_day::text || k.kind) limit 2;
    end if;
  end if;

  select * into v_p from pass_progress p where p.season_id = v_s.id and p.user_id = p_user;
  return jsonb_build_object(
    'season', jsonb_build_object('id', v_s.id, 'name', v_s.name, 'endsAt', v_s.ends_at),
    'xp', coalesce(v_p.xp, 0),
    'levelXp', pass_level_xp(),
    'level', least(coalesce(v_p.xp, 0) / pass_level_xp(), jsonb_array_length(v_rew)),
    'maxLevel', jsonb_array_length(v_rew),
    'premium', coalesce(v_p.premium, false),
    'price', pass_price(),
    'bonusXp', greatest(setting_num('pass_bonus_xp', 20), 0)::int,
    'rewards', v_rew,
    'claims', coalesce((select jsonb_agg(jsonb_build_object('level', c.level, 'lane', c.lane, 'reward', c.reward) order by c.level)
                        from pass_claims c where c.season_id = v_s.id and c.user_id = p_user), '[]'::jsonb),
    'orders', (select jsonb_agg(jsonb_build_object('kind', o.kind, 'target', o.target, 'xp', o.xp, 'done', o.done,
                 'progress', case when o.done then o.target else least(pass_order_progress(p_user, v_day, o.kind), o.target) end)
                 order by (o.kind <> 'tap'), o.kind)
               from pass_orders o where o.user_id = p_user and o.day = v_day),
    'ordersResetAt', (v_day + 1)::timestamp at time zone 'utc',
    'balance', v_bal);
end;
$$;

-- Отдать выполненный заказ: начисляется пар.
create or replace function pass_order_done(p_user bigint, p_kind text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_s    pass_seasons;
  v_day  date := pass_day();
  v_o    pass_orders;
  v_gain int;
  v_all  boolean;
begin
  v_s := pass_season();
  if v_s.id is null then raise exception 'pass_off'; end if;
  perform 1 from users where id = p_user for update;
  if not found then raise exception 'user_not_found'; end if;

  select * into v_o from pass_orders o where o.user_id = p_user and o.day = v_day and o.kind = p_kind;
  if not found then raise exception 'order_not_found'; end if;
  if v_o.done then raise exception 'already_claimed'; end if;
  if pass_order_progress(p_user, v_day, p_kind) < v_o.target then raise exception 'order_not_ready'; end if;

  update pass_orders set done = true where user_id = p_user and day = v_day and kind = p_kind;
  v_all := not exists (select 1 from pass_orders o where o.user_id = p_user and o.day = v_day and not o.done);
  v_gain := v_o.xp + case when v_all then greatest(setting_num('pass_bonus_xp', 20), 0)::int else 0 end;

  insert into pass_progress (season_id, user_id, xp) values (v_s.id, p_user, v_gain)
  on conflict (season_id, user_id) do update set xp = pass_progress.xp + excluded.xp;
  return jsonb_build_object('xp', v_gain, 'allDone', v_all);
end;
$$;

-- Выдать награду игроку (строка users уже заблокирована). Все монеты — через ledger.
create or replace function pass_grant(p_user bigint, p_reward jsonb) returns void
language plpgsql security definer set search_path = public as $$
declare
  v_now     timestamptz := clock_timestamp();
  v_coins   bigint := greatest(coalesce((p_reward ->> 'coins')::bigint, 0), 0);
  v_boost   int := greatest(coalesce((p_reward ->> 'boost')::int, 0), 0);
  v_vip     int := greatest(coalesce((p_reward ->> 'vip')::int, 0), 0);
  v_balance bigint;
begin
  update users u set
    balance = u.balance + v_coins,
    bonus_spins = u.bonus_spins + greatest(coalesce((p_reward ->> 'spins')::int, 0), 0),
    steal_charges = u.steal_charges + greatest(coalesce((p_reward ->> 'steals')::int, 0), 0),
    tap_boost_until = case when v_boost > 0
      then greatest(coalesce(u.tap_boost_until, v_now), v_now) + make_interval(mins => v_boost) else u.tap_boost_until end,
    vip_until = case when v_vip > 0
      then greatest(coalesce(u.vip_until, v_now), v_now) + make_interval(hours => v_vip) else u.vip_until end
  where u.id = p_user returning u.balance into v_balance;
  if v_coins > 0 then
    insert into ledger (user_id, amount, balance_after, reason) values (p_user, v_coins, v_balance, 'pass_reward');
  end if;
end;
$$;

-- Забрать награду уровня. Для счастливого пельменя p_pick — какой из трёх выбрал игрок (1..3).
create or replace function pass_claim(p_user bigint, p_level int, p_lane text, p_pick int default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_s      pass_seasons;
  v_p      pass_progress;
  v_reward jsonb;
  v_plate  jsonb;
  v_bal    bigint;
begin
  if p_lane is null or p_lane not in ('free', 'premium') then raise exception 'bad_lane'; end if;
  v_s := pass_season();
  if v_s.id is null then raise exception 'pass_off'; end if;
  perform 1 from users where id = p_user for update;
  if not found then raise exception 'user_not_found'; end if;

  select * into v_p from pass_progress p where p.season_id = v_s.id and p.user_id = p_user;
  if p_level is null or p_level < 1 or p_level > coalesce(v_p.xp, 0) / pass_level_xp() then raise exception 'level_locked'; end if;
  if p_lane = 'premium' and not v_p.premium then raise exception 'premium_required'; end if;
  v_reward := pass_rewards() -> (p_level - 1) -> p_lane;
  if v_reward is null then raise exception 'level_locked'; end if;
  if exists (select 1 from pass_claims c where c.season_id = v_s.id and c.user_id = p_user
             and c.level = p_level and c.lane = p_lane) then raise exception 'already_claimed'; end if;

  if v_reward ? 'lucky' then
    if p_pick is null or p_pick not between 1 and 3 then raise exception 'bad_pick'; end if;
    select jsonb_agg(f order by gen_random_uuid()) into v_plate
    from jsonb_array_elements(pass_fillings((v_reward ->> 'lucky')::int)) as t(f);
    v_reward := v_plate -> (p_pick - 1);
  end if;

  insert into pass_claims (season_id, user_id, level, lane, reward) values (v_s.id, p_user, p_level, p_lane, v_reward);
  perform pass_grant(p_user, v_reward);
  select u.balance into v_bal from users u where u.id = p_user;
  return jsonb_build_object('reward', v_reward, 'plate', v_plate, 'balance', v_bal);
end;
$$;

-- Забрать всё сразу, кроме счастливых пельменей: их игрок выбирает сам.
create or replace function pass_claim_all(p_user bigint) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_s     pass_seasons;
  v_p     pass_progress;
  v_r     record;
  v_sum   jsonb := '{}'::jsonb;
  v_key   text;
  v_count int := 0;
  v_bal   bigint;
begin
  v_s := pass_season();
  if v_s.id is null then raise exception 'pass_off'; end if;
  perform 1 from users where id = p_user for update;
  if not found then raise exception 'user_not_found'; end if;
  select * into v_p from pass_progress p where p.season_id = v_s.id and p.user_id = p_user;

  for v_r in
    select (r ->> 'level')::int as level, l.lane, r -> l.lane as reward
    from jsonb_array_elements(pass_rewards()) as t(r), (values ('free'), ('premium')) as l(lane)
    where (r ->> 'level')::int <= coalesce(v_p.xp, 0) / pass_level_xp()
      and (l.lane = 'free' or v_p.premium)
      and not (r -> l.lane ? 'lucky')
      and not exists (select 1 from pass_claims c where c.season_id = v_s.id and c.user_id = p_user
                      and c.level = (r ->> 'level')::int and c.lane = l.lane)
  loop
    insert into pass_claims (season_id, user_id, level, lane, reward) values (v_s.id, p_user, v_r.level, v_r.lane, v_r.reward);
    v_count := v_count + 1;
    foreach v_key in array array['coins', 'spins', 'steals', 'boost', 'vip'] loop
      if v_r.reward ? v_key then
        v_sum := jsonb_set(v_sum, array[v_key],
          to_jsonb(coalesce((v_sum ->> v_key)::bigint, 0) + (v_r.reward ->> v_key)::bigint));
      end if;
    end loop;
  end loop;
  if v_count = 0 then raise exception 'nothing_to_claim'; end if;

  perform pass_grant(p_user, v_sum);
  select u.balance into v_bal from users u where u.id = p_user;
  return jsonb_build_object('reward', v_sum, 'count', v_count, 'balance', v_bal);
end;
$$;

-- Купить «сметану» на текущий сезон.
create or replace function pass_buy(p_user bigint) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_s     pass_seasons;
  v_price bigint := pass_price();
  v_bal   bigint;
begin
  v_s := pass_season();
  if v_s.id is null then raise exception 'pass_off'; end if;
  select u.balance into v_bal from users u where u.id = p_user for update;
  if not found then raise exception 'user_not_found'; end if;
  if exists (select 1 from pass_progress p where p.season_id = v_s.id and p.user_id = p_user and p.premium) then
    raise exception 'already_owned';
  end if;
  if v_bal < v_price then raise exception 'insufficient_funds'; end if;

  if v_price > 0 then
    v_bal := v_bal - v_price;
    update users set balance = v_bal where id = p_user;
    insert into ledger (user_id, amount, balance_after, reason) values (p_user, -v_price, v_bal, 'pass_buy');
  end if;
  insert into pass_progress (season_id, user_id, premium) values (v_s.id, p_user, true)
  on conflict (season_id, user_id) do update set premium = true;
  return jsonb_build_object('balance', v_bal);
end;
$$;

revoke all on function pass_level_xp(), pass_price(), pass_day(), pass_scale(jsonb, numeric), pass_rewards(),
  pass_fillings(int), pass_season(), pass_order_progress(bigint, date, text), pass_grant(bigint, jsonb),
  pass_state(bigint, boolean), pass_order_done(bigint, text), pass_claim(bigint, int, text, int),
  pass_claim_all(bigint), pass_buy(bigint) from public, anon, authenticated;
grant execute on function pass_state(bigint, boolean), pass_order_done(bigint, text),
  pass_claim(bigint, int, text, int), pass_claim_all(bigint), pass_buy(bigint) to service_role;

notify pgrst, 'reload schema';
