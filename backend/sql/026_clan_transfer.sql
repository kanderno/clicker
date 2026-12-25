-- Этап 22: глава клана передаёт главенство другому участнику.
-- Новый глава получает все права (заявки, приглашения, исключение, прогнозы клана),
-- прежний остаётся в клане обычным участником. Открытые прогнозы клана переходят к новому главе:
-- итог по ним подводит он, и рейтинг честности считается ему.

create or replace function community_transfer(p_owner bigint, p_target bigint) returns void
language plpgsql security definer set search_path = public
as $$
declare
  v_comm bigint := community_owned(p_owner);
begin
  if p_target = p_owner then raise exception 'cannot_transfer_self'; end if;
  perform 1 from community_members where user_id = p_target and community_id = v_comm for update;
  if not found then raise exception 'not_member'; end if;

  update community_members set role = 'member' where user_id = p_owner;
  update community_members set role = 'owner' where user_id = p_target;
  update communities set owner_id = p_target where id = v_comm;
  update events set creator_id = p_target where community_id = v_comm and status = 'open';
end;
$$;

revoke all on function community_transfer(bigint, bigint) from public, anon, authenticated;
grant execute on function community_transfer(bigint, bigint) to service_role;
