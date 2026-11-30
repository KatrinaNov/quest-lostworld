begin;

-- Resolve an existing temple and admit the caller before the client opens the scene.
create or replace function public.temple_room_entry(
  p_room_code text,
  p_name text,
  p_color integer
) returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_room text := upper(trim(p_room_code));
  v_user text := auth.uid()::text;
  v_team jsonb;
  v_phase text;
  v_name text := trim(p_name);
begin
  if v_user is null then raise exception 'Authentication required'; end if;
  if v_room is null or v_room !~ '^[A-Z0-9]{6}$' then raise exception 'Invalid room code'; end if;

  select team, phase into v_team, v_phase
  from public.temple_quest_states where room_code = v_room for update;
  if not found then return 'none'; end if;

  if exists (select 1 from jsonb_array_elements(v_team) as member(value) where value->>'id' = v_user) then
    return 'temple';
  end if;
  if v_phase = 'transitioned' then return 'none'; end if;
  if jsonb_array_length(v_team) >= 4 then return 'full'; end if;

  -- A temple whose roster has never been initialized still takes it from the normal first sync.
  if jsonb_array_length(v_team) = 0 then return 'temple'; end if;
  if v_name is null or char_length(v_name) not between 1 and 14
     or p_color is null or p_color not between 0 and 16777215 then
    raise exception 'Invalid temple player';
  end if;

  update public.temple_quest_states
  set team = team || jsonb_build_array(jsonb_build_object('id', v_user, 'name', v_name, 'color', p_color)),
      revision = revision + 1, updated_at = now()
  where room_code = v_room;

  return 'temple';
end;
$$;

revoke all on function public.temple_room_entry(text, text, integer) from public, anon;
grant execute on function public.temple_room_entry(text, text, integer) to authenticated;

commit;
