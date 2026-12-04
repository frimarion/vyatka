-- Финал квартала виден в приложении; состав заполняется в расписании вручную.
alter table public.tournaments
  add column if not exists is_quarterly_final boolean not null default false;

alter table public.tournaments drop constraint if exists tournaments_one_final_kind;
alter table public.tournaments add constraint tournaments_one_final_kind
  check (not (is_monthly_final and is_quarterly_final));

create or replace function public.vp_app_register(p_token text, p_tournament_id bigint)
returns json
language plpgsql
security definer
set search_path = public
as $$
declare
  v_id      bigint := public.vp_session_player(p_token);
  v_slots   integer;
  v_status  text;
  v_final   boolean;
  v_quarter_final boolean;
  v_taken   integer;
  v_count   integer;
begin
  select t.slots, t.status, t.is_monthly_final, t.is_quarterly_final
    into v_slots, v_status, v_final, v_quarter_final
    from public.tournaments t where t.id = p_tournament_id
     for update;
  if v_status is null then
    raise exception 'tournament_not_found';
  end if;
  if v_quarter_final then
    raise exception 'quarterly_registration_closed';
  end if;
  if v_final then
    raise exception 'final_invite_only';
  end if;
  if v_status not in ('open', 'running') then
    raise exception 'registration_closed';
  end if;

  if v_slots is not null then
    select count(*) into v_taken
      from public.registrations
     where tournament_id = p_tournament_id and status = 'registered';
    if v_taken >= v_slots and not exists (
      select 1 from public.registrations
       where tournament_id = p_tournament_id and player_id = v_id and status = 'registered'
    ) then
      raise exception 'tournament_full';
    end if;
  end if;

  insert into public.registrations (tournament_id, player_id, status)
  values (p_tournament_id, v_id, 'registered')
  on conflict (tournament_id, player_id)
    do update set status = 'registered', created_at = now();

  select registered_count into v_count from public.tournaments where id = p_tournament_id;
  return json_build_object('registered', true, 'registered_count', coalesce(v_count, 0));
end;
$$;

create or replace function public.vp_app_helper_set_reg(
  p_token text, p_tournament_id bigint, p_player_id bigint, p_on boolean)
returns json
language plpgsql
security definer
set search_path = public
as $$
declare
  v_status text;
  v_quarter_final boolean;
  v_count  integer;
begin
  perform public._vp_helper(p_token);

  select t.status, t.is_quarterly_final into v_status, v_quarter_final
    from public.tournaments t where t.id = p_tournament_id for update;
  if v_status is null then
    raise exception 'tournament_not_found';
  end if;
  if v_quarter_final then
    raise exception 'quarterly_registration_closed';
  end if;
  if v_status not in ('open', 'running') then
    raise exception 'registration_closed';
  end if;
  if not exists (select 1 from public.players where id = p_player_id) then
    raise exception 'player_not_found';
  end if;

  if p_on then
    insert into public.registrations (tournament_id, player_id, status)
    values (p_tournament_id, p_player_id, 'registered')
    on conflict (tournament_id, player_id)
      do update set status = 'registered', created_at = now();
  else
    update public.registrations
       set status = 'cancelled'
     where tournament_id = p_tournament_id and player_id = p_player_id;
    perform public.vp_unsync_registration(p_tournament_id, p_player_id);
  end if;

  select registered_count into v_count from public.tournaments where id = p_tournament_id;
  return json_build_object('registered', p_on, 'registered_count', coalesce(v_count, 0));
end;
$$;

create or replace function public.vp_app_rating(p_period text default 'month')
returns table (player_id bigint, name text, points bigint, games bigint, wins bigint, rank bigint,
               photo_url text, level integer, rank_key text, ko bigint)
language sql stable security definer set search_path = public
as $$
  with period as (
    select case
      when p_period = 'month' then date_trunc('month', now() at time zone 'Europe/Moscow')
      when p_period = 'year' then date_trunc('year', now() at time zone 'Europe/Moscow')
      when p_period ~ '^[0-9]{4}-(0[1-9]|1[0-2])$' and left(p_period, 4) <> '0000'
        then to_date(p_period || '-01', 'YYYY-MM-DD')::timestamp
    end as starts
  ), eligible as (
    select tr.id from public.tournament_results tr cross join period p
    where (p_period = 'all' or (
      tr.played_at >= (p.starts at time zone 'Europe/Moscow')
      and tr.played_at < ((p.starts + case when p_period = 'year'
        then interval '1 year' else interval '1 month' end) at time zone 'Europe/Moscow')))
      and tr.played_at <= now()
      and (tr.tournament_id is null or exists (
        select 1 from public.tournaments t
         where t.id = tr.tournament_id and t.status = 'past' and not t.is_monthly_final and not t.is_quarterly_final))
      and exists (select 1 from public.tournament_result_players r where r.result_id = tr.id)
      and not exists (select 1 from public.tournament_result_players r
        where r.result_id = tr.id and (r.place is null or r.place < 1))
  ), totals as (
    select p.id as player_id, coalesce(p.name, max(r.name)) as name,
      sum(r.points::bigint + r.ko_pts) as points, count(distinct r.result_id) as games,
      count(*) filter (where r.place = 1) as wins, max(p.photo_url) as photo_url,
      coalesce(sum(r.ko), 0)::bigint as ko
    from public.tournament_result_players r join eligible e on e.id = r.result_id
    left join public.players p on p.id = r.player_id or (r.player_id is null and p.name_key = r.name_key)
    group by p.id, case when p.id is null then r.name_key end
  ), bonus as (
    select a.player_id, sum(a.points)::bigint as points
    from public.rating_adjustments a cross join period p
    where (p_period = 'all' or (
      a.awarded_at >= (p.starts at time zone 'Europe/Moscow')
      and a.awarded_at < ((p.starts + case when p_period = 'year'
        then interval '1 year' else interval '1 month' end) at time zone 'Europe/Moscow')))
      and a.awarded_at <= now()
    group by a.player_id
  ), combined as (
    select t.player_id, t.name, t.points + coalesce(b.points, 0) as points, t.games, t.wins, t.photo_url, t.ko
      from totals t left join bonus b on b.player_id = t.player_id
    union all
    select p.id, p.name, b.points, 0::bigint, 0::bigint, p.photo_url, 0::bigint
      from bonus b join public.players p on p.id = b.player_id
     where not exists (select 1 from totals t where t.player_id = b.player_id)
  )
  select t.player_id, t.name, t.points, t.games, t.wins, case when t.points > 0 then rank() over (order by t.points desc)
           else row_number() over (order by t.points desc, t.name, t.player_id) end, t.photo_url,
         lv.level, lv.rank_key, t.ko
    from combined t
    left join public.vp_xp_totals x on x.player_id = t.player_id
    left join lateral (
      select l.level, l.rank_key from public.vp_levels l
       where t.player_id is not null and l.xp_from <= coalesce(x.xp, 0)
       order by l.level desc limit 1
    ) lv on true
   order by t.points desc, t.name, t.player_id;
$$;

-- Ачивка выводится из опубликованных результатов за всё время и учитывает исправления.
create or replace function public.vp_is_quarterly_champion(p_player_id bigint)
returns boolean
language sql stable set search_path = public
as $$
  select exists (
    select 1
    from public.tournaments t
    join lateral (
      select tr.id
        from public.tournament_results tr
       where tr.tournament_id = t.id and tr.played_at <= now()
       order by tr.id desc limit 1
    ) result on true
    join public.tournament_result_players winner on winner.result_id = result.id and winner.place = 1
    join public.players p on p.id = p_player_id
   where t.is_quarterly_final and t.status = 'past'
     and (winner.player_id = p.id or (winner.player_id is null and winner.name_key = p.name_key))
     and not exists (
       select 1 from public.tournament_result_players r
        where r.result_id = result.id and (r.place is null or r.place < 1 or (r.place = 1 and r.id <> winner.id))
     )
  );
$$;
revoke all on function public.vp_is_quarterly_champion(bigint) from public, anon, authenticated;

create or replace function public.vp_app_me(p_token text)
returns json
language plpgsql
security definer
set search_path = public
as $$
declare
  v_id bigint := public.vp_session_player(p_token);
  v_key text;
begin
  select name_key into v_key from public.players where id = v_id;

  return json_build_object(
    'player', public.vp_player_json(v_id),
    'quarterly_champion', public.vp_is_quarterly_champion(v_id),
    'registrations', coalesce((
      select json_agg(r.tournament_id order by r.created_at)
        from public.registrations r
       where r.player_id = v_id and r.status = 'registered'
    ), '[]'::json),
    -- Сыгранное берём из снимков CRM: комнату могли сбросить, а отчёт остаётся.
    -- Игрока без player_id (его вписали руками) подбираем по свёрнутому имени —
    -- так же, как это делает CRM.
    'history', coalesce((
      select json_agg(h order by h.played_at desc)
        from (
          select tr.name, tr.played_at, trp.place, trp.ko, (trp.points + trp.ko_pts) as points, trp.entries,
                 tr.tournament_id, t.card_art, t.is_quarterly_final
            from public.tournament_result_players trp
            join public.tournament_results tr on tr.id = trp.result_id
            left join public.tournaments t on t.id = tr.tournament_id
           where trp.player_id = v_id or (trp.player_id is null and trp.name_key = v_key)
           order by tr.played_at desc
           limit 30
        ) h
    ), '[]'::json),
    'level', (public.vp_player_level(v_id)::jsonb || jsonb_build_object('events', coalesce((
      select jsonb_agg(e order by e.at desc)
        from (
          select l.grp, max(l.at) as at, max(l.title) as title, sum(l.xp) as xp,
                 jsonb_agg(jsonb_build_object('kind', l.kind, 'xp', l.xp, 'n', l.n)
                   order by array_position(array['game', 'first', 'prereg', 'place', 'ko', 'month', 'profile'], l.kind)) as parts
            from public.vp_xp_ledger l
           where l.player_id = v_id
           group by l.grp
           order by max(l.at) desc
           limit 20
        ) e
    ), '[]'::jsonb)))::json
  );
end;
$$;

create or replace function public.vp_app_player_public(p_player_id bigint)
returns json
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_name text;
  v_photo text;
  v_key text;
begin
  select name, photo_url, name_key into v_name, v_photo, v_key
    from public.players where id = p_player_id;
  if not found then
    raise exception 'player_not_found';
  end if;

  return (
    with h as (
      select tr.name, tr.played_at, trp.place, trp.ko, (trp.points + trp.ko_pts) as points, trp.entries,
             tr.tournament_id, t.card_art, t.is_quarterly_final
        from public.tournament_result_players trp
        join public.tournament_results tr on tr.id = trp.result_id
        left join public.tournaments t on t.id = tr.tournament_id
       where trp.player_id = p_player_id
          or (trp.player_id is null and trp.name_key = v_key)
    )
    select json_build_object(
      'player', json_build_object('id', p_player_id, 'name', v_name, 'photo_url', v_photo),
      'quarterly_champion', public.vp_is_quarterly_champion(p_player_id),
      -- Статистика — по всей истории, а список — последние 30, как в своём профиле.
      'stats', (select json_build_object(
          'games', count(*),
          'wins',  count(*) filter (where place = 1),
          'top3',  count(*) filter (where place between 1 and 3),
          'ko',    coalesce(sum(ko), 0))
        from h),
      'history', coalesce((
        select json_agg(x order by x.played_at desc)
          from (select * from h order by played_at desc limit 30) x
      ), '[]'::json),
      'level', public.vp_player_level(p_player_id)
    )
  );
end;
$$;

notify pgrst, 'reload schema';
