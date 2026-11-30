begin;

alter table public.castle_quest_states add column if not exists boss jsonb;

-- A complete room from before the fight already had access to the chest.
update public.castle_quest_states
set boss = '{"startsAt":0,"lives":0,"hitRound":-1,"hits":[]}'::jsonb, revision = revision + 1
where opened_mask = 15 and boss is null;

do $$
begin
  if to_regprocedure('public.castle_quest_seal_action(text,integer,text)') is null then
    alter function public.castle_quest_action(text, integer, text) rename to castle_quest_seal_action;
  end if;
end;
$$;
revoke all on function public.castle_quest_seal_action(text, integer, text) from public, anon, authenticated;

create or replace function public.castle_quest_action(
  p_room_code text,
  p_seal integer default null,
  p_answer text default null
) returns jsonb
language plpgsql security definer
set search_path = public
as $$
declare
  v_room text := upper(trim(p_room_code));
  v_uid text := auth.uid()::text;
  v_answer text := upper(trim(p_answer));
  v_state public.castle_quest_states%rowtype;
  v_team jsonb;
  v_response jsonb;
  v_boss jsonb;
  v_hits jsonb;
  v_now bigint;
  v_elapsed bigint;
  v_round bigint;
  v_lives integer;
  -- Keep these timings aligned with castleBoss.ts.
  v_preparation_ms constant integer := 6000;
  v_strike_offset constant integer := 3900;
  v_wave_ms constant integer := 8900;
begin
  if p_seal is null and v_answer ~ '^BOSS_HIT:[0-9]{1,12}$' then
    select team into v_team from public.maze_quest_states
      where room_code = v_room and completed and team ? v_uid;
    if v_team is null then raise exception 'The team must complete the labyrinth'; end if;

    select * into v_state from public.castle_quest_states where room_code = v_room for update;
    v_now := floor(extract(epoch from clock_timestamp()) * 1000)::bigint;
    v_boss := v_state.boss;
    v_response := jsonb_build_object('result', 'missed');
    if v_boss is not null then
      v_lives := (v_boss->>'lives')::integer;
      v_elapsed := v_now - (v_boss->>'startsAt')::bigint;
      v_round := substring(v_answer from 10)::bigint;
      if v_lives > 0 and v_elapsed >= 0 and v_round = v_elapsed / v_wave_ms
         and v_elapsed % v_wave_ms >= v_strike_offset then
        v_hits := case when v_round = (v_boss->>'hitRound')::bigint then v_boss->'hits' else '[]'::jsonb end;
        if not v_hits ? v_uid then
          v_hits := v_hits || jsonb_build_array(v_uid);
          if v_hits @> v_team then v_lives := v_lives - 1; end if;
          v_boss := v_boss || jsonb_build_object('lives', v_lives, 'hitRound', v_round, 'hits', v_hits);
          update public.castle_quest_states
          set boss = v_boss, revision = revision + 1
          where room_code = v_room returning * into v_state;
        end if;
        v_response := jsonb_build_object('result', case when v_lives = 0 then 'completed' else 'hit' end);
      end if;
    end if;
    v_response := v_response || jsonb_build_object('state', jsonb_build_object(
      'revision', coalesce(v_state.revision, 0), 'openedMask', coalesce(v_state.opened_mask, 0),
      'mirrorTeam', v_team, 'mirrorHolds', coalesce(v_state.mirror_holds, '{}'::jsonb)
    ));
  else
    v_response := public.castle_quest_seal_action(v_room, p_seal, p_answer);
    select * into strict v_state from public.castle_quest_states where room_code = v_room;
    v_now := floor(extract(epoch from clock_timestamp()) * 1000)::bigint;
    if v_state.opened_mask = 15 and v_state.boss is null then
      update public.castle_quest_states
      set boss = jsonb_build_object('startsAt', v_now + v_preparation_ms, 'lives', 3, 'hitRound', -1, 'hits', '[]'::jsonb),
          revision = revision + 1
      where room_code = v_room and boss is null returning * into v_state;
      if not found then
        select * into strict v_state from public.castle_quest_states where room_code = v_room;
      end if;
    end if;
  end if;

  return v_response || jsonb_build_object('serverTime', v_now, 'state',
    (v_response->'state') || jsonb_build_object('revision', coalesce(v_state.revision, 0), 'boss', v_state.boss));
end;
$$;

revoke all on function public.castle_quest_action(text, integer, text) from public, anon;
grant execute on function public.castle_quest_action(text, integer, text) to authenticated;

commit;
