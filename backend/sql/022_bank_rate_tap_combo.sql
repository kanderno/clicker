-- Этап 18: курс банка из админки и комбо за быстрые тапы. Выполнить целиком в Supabase -> SQL Editor.
--
-- Банк:
--  * ставка в час и сколько часов копятся проценты теперь настройки админа:
--    bank_rate_pct (процент в час, по умолчанию 0.2) и bank_max_hours (по умолчанию 168 = 7 суток);
--  * проценты считаются при чтении, поэтому новая ставка действует и на ещё не капитализированную часть.
--
-- Комбо «Жар плиты»:
--  * чем быстрее тапаешь, тем больше монет за тап: от tap_combo_tps1 тапов/сек (5) — +tap_combo_bonus1 (1),
--    от tap_combo_tps2 тапов/сек (8) — +tap_combo_bonus2 (2) к каждому тапу пачки;
--  * темп считает сервер: принятые тапы / время пачки. Клиент присылает, сколько секунд он тапал,
--    но это время не может быть меньше count/15 (серверный лимит) и больше времени с прошлой пачки;
--  * бонус идёт в ledger вместе с тапами (reason 'tap').

-- ---------- банк ----------
create or replace function bank_rate() returns numeric language sql stable as $$
  select least(greatest(setting_num('bank_rate_pct', 0.2), 0), 5) / 100 $$;

create or replace function bank_max_hours() returns int language sql stable as $$
  select least(greatest(setting_num('bank_max_hours', 168), 1), 720)::int $$;

-- ---------- комбо тапов ----------
create or replace function tap_combo_bonus(p_tps numeric) returns bigint language sql stable as $$
  select case
    when p_tps >= setting_num('tap_combo_tps2', 8) then greatest(setting_num('tap_combo_bonus2', 2), 0)
    when p_tps >= setting_num('tap_combo_tps1', 5) then greatest(setting_num('tap_combo_bonus1', 1), 0)
    else 0 end::bigint $$;

-- Тип результата и аргументы меняются, поэтому функцию пересоздаём.
drop function if exists apply_taps(bigint, int);
create or replace function apply_taps(p_user bigint, p_count int, p_active numeric default null)
returns table (new_balance bigint, accepted int, bonus bigint)
language plpgsql
security definer
set search_path = public
as $$
declare
  c_rate          constant int     := 15;
  c_max_elapsed   constant numeric := 30;
  c_first_elapsed constant numeric := 10;
  v_last    timestamptz;
  v_balance bigint;
  v_level   int;
  v_boost   timestamptz;
  v_now     timestamptz := clock_timestamp();
  v_elapsed numeric;
  v_allowed int;
  v_active  numeric;
  v_bonus   bigint := 0;
  v_coins   bigint;
begin
  if p_count is null or p_count <= 0 then
    raise exception 'bad_count';
  end if;

  select u.balance, u.last_tap_at, u.tap_level, u.tap_boost_until into v_balance, v_last, v_level, v_boost
  from users u where u.id = p_user for update;
  if not found then
    raise exception 'user_not_found';
  end if;

  if v_last is null then
    v_elapsed := c_first_elapsed;
  else
    v_elapsed := least(extract(epoch from (v_now - v_last)), c_max_elapsed);
  end if;

  v_allowed := least(p_count, floor(v_elapsed * c_rate)::int);

  if v_allowed <= 0 then
    new_balance := v_balance;
    accepted := 0;
    bonus := 0;
    return next;
    return;
  end if;

  -- Темп пачки. Время тапания от клиента зажато: не быстрее серверного лимита и не дольше, чем прошло.
  if p_active is not null and p_active > 0 then
    v_active := least(greatest(p_active, v_allowed::numeric / c_rate), greatest(v_elapsed, v_allowed::numeric / c_rate));
    v_bonus := v_allowed * tap_combo_bonus(v_allowed / v_active);
  end if;

  v_coins := v_allowed * tap_value(v_level, v_boost) + v_bonus;
  v_balance := v_balance + v_coins;
  update users set balance = v_balance, last_tap_at = v_now where id = p_user;
  insert into ledger (user_id, amount, balance_after, reason)
  values (p_user, v_coins, v_balance, 'tap');

  new_balance := v_balance;
  accepted := v_allowed;
  bonus := v_bonus;
  return next;
end;
$$;

revoke all on function tap_combo_bonus(numeric) from public, anon, authenticated;
revoke all on function apply_taps(bigint, int, numeric) from public, anon, authenticated;
grant execute on function apply_taps(bigint, int, numeric) to service_role;

notify pgrst, 'reload schema';
