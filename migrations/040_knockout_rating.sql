-- Нокауты дают очки рейтинга в новых отчётах. Очки за места хранятся отдельно
-- для расчёта призовых финишей и опыта. Исторические отчёты не обновляются.

alter table public.tournament_results
  add column if not exists rating_ko boolean not null default false;

create or replace function public.vp_keep_finished_timer_stopped()
returns trigger language plpgsql set search_path = public as $$
begin
  if old.state#>>'{tournament,finishedAt}' is not null
     and old.state#>>'{tournament,createdAt}' = new.state#>>'{tournament,createdAt}' then
    new.state := jsonb_set(new.state, '{tournament,finishedAt}', old.state#>'{tournament,finishedAt}');
    if old.state#>>'{tournament,ratingKo}' = 'true' then
      new.state := jsonb_set(new.state, '{tournament,ratingKo}', 'true'::jsonb);
    end if;
  end if;
  if new.state#>>'{tournament,finishedAt}' is not null then
    new.state := jsonb_set(new.state, '{timer}', coalesce(new.state->'timer', '{}'::jsonb) ||
      '{"isRunning":false,"isPaused":false,"levelEndAt":null,"pauseRemainingSec":null,"breakUntil":null,"savedRemainingSec":null,"finalTableActive":false}'::jsonb);
  end if;
  return new;
end;
$$;

create or replace function public.vp_finish_tournament(
  p_room_id text, p_tournament_id bigint, p_expected_state jsonb, p_snapshot jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_state jsonb;
  v_tournament public.tournaments%rowtype;
  v_result_id bigint;
  v_key text;
  v_count integer;
  v_rating_ko boolean;
  v_rows jsonb := p_snapshot->'players';
  v_finished text := to_char(clock_timestamp() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
begin
  if auth.uid() is null or not public.can_access_room(p_room_id) then
    raise exception 'Нет доступа к завершению турнира';
  end if;
  select * into v_tournament from public.tournaments where id = p_tournament_id for update;
  if not found or v_tournament.room_id is distinct from p_room_id then
    raise exception 'Привязка турнира изменилась. Обнови страницу';
  end if;
  if v_tournament.status = 'cancelled' then
    raise exception 'Отменённый турнир нельзя завершить';
  end if;
  select state into v_state from public.rooms where room_id = p_room_id for update;
  if not found then raise exception 'Комната не найдена'; end if;
  if v_state is distinct from p_expected_state then
    raise exception 'Данные турнира изменились. Проверь оплаты и места заново';
  end if;
  if jsonb_typeof(v_rows) is distinct from 'array' then
    raise exception 'Нет результатов игроков';
  end if;
  v_count := jsonb_array_length(v_rows);
  if v_count < 2 or exists (
    select 1 from jsonb_to_recordset(v_rows) as p(place integer)
    where p.place is null or p.place < 1 or p.place > v_count
  ) or (select count(distinct p.place) from jsonb_to_recordset(v_rows) as p(place integer)) <> v_count then
    raise exception 'Укажи итоговые места всех игроков без пропусков и повторов';
  end if;
  -- Снимок обязан содержать ровно пришедших игроков свежей комнаты.
  if exists (
    (select btrim(regexp_replace(p->>'name', '\s+', ' ', 'g')) from jsonb_array_elements(v_state->'players') p
      where (p->>'present')::boolean
     except all select p.name from jsonb_to_recordset(v_rows) as p(name text))
    union all
    (select p.name from jsonb_to_recordset(v_rows) as p(name text)
     except all select btrim(regexp_replace(p->>'name', '\s+', ' ', 'g')) from jsonb_array_elements(v_state->'players') p
      where (p->>'present')::boolean)
  ) then raise exception 'Состав отчёта не совпадает с игроками комнаты'; end if;
  if nullif(v_state#>>'{tournament,createdAt}', '') is null then
    raise exception 'В комнате не указана дата создания турнира';
  end if;
  v_key := p_room_id || '__' || (v_state#>>'{tournament,createdAt}');
  v_rating_ko := coalesce((v_state#>>'{tournament,ratingKo}')::boolean, false)
    or (v_state#>>'{tournament,finishedAt}' is null and v_tournament.status <> 'past'
        and coalesce((p_snapshot#>>'{result,rating_ko}')::boolean, false));

  insert into public.tournament_results (
    report_key, room_id, tournament_id, name, played_at, buy_in, players_count,
    entries, reentries, expected, paid, debt, transfer, cash, card, created_by, rating_ko
  ) select v_key, p_room_id, p_tournament_id,
    coalesce(nullif(v_state#>>'{tournament,name}', ''), v_tournament.name),
    (v_state#>>'{tournament,createdAt}')::timestamptz,
    coalesce((v_state#>>'{tournament,defaultBuyIn}')::integer, 0), v_count,
    sum(p.entries), sum(p.reentries), sum(p.expected), sum(p.paid), sum(p.debt),
    sum(p.transfer), sum(p.cash), sum(p.card), auth.uid(), v_rating_ko
  from jsonb_to_recordset(v_rows) as p(entries integer, reentries integer, expected integer,
    paid integer, debt integer, transfer integer, cash integer, card integer)
  on conflict (report_key) do update set
    tournament_id = excluded.tournament_id, name = excluded.name, played_at = excluded.played_at,
    buy_in = excluded.buy_in, players_count = excluded.players_count, entries = excluded.entries,
    reentries = excluded.reentries, expected = excluded.expected, paid = excluded.paid,
    debt = excluded.debt, transfer = excluded.transfer, cash = excluded.cash, card = excluded.card,
    rating_ko = excluded.rating_ko
  returning id into v_result_id;

  delete from public.tournament_result_players where result_id = v_result_id;
  insert into public.tournament_result_players (
    result_id, player_id, name, place, entries, reentries, ko, ko_pts, points,
    buy_in, expected, paid, debt, transfer, cash, card
  ) select v_result_id, p.player_id, p.name, p.place, p.entries, p.reentries, p.ko,
    case when v_rating_ko then 20 * p.ko else 0 end, p.points,
    p.buy_in, p.expected, p.paid, p.debt, p.transfer, p.cash, p.card
  from jsonb_to_recordset(v_rows) as p(player_id bigint, name text, place integer,
    entries integer, reentries integer, ko integer, points integer, buy_in integer,
    expected integer, paid integer, debt integer, transfer integer, cash integer, card integer);

  v_state := jsonb_set(v_state, '{timer}', coalesce(v_state->'timer', '{}'::jsonb) ||
    '{"isRunning":false,"isPaused":false,"levelEndAt":null,"pauseRemainingSec":null,"breakUntil":null,"savedRemainingSec":null,"finalTableActive":false}'::jsonb);
  if v_rating_ko then
    v_state := jsonb_set(v_state, '{tournament,ratingKo}', 'true'::jsonb);
    if jsonb_typeof(p_snapshot->'rating') = 'object' then
      v_state := jsonb_set(v_state, '{rating}', p_snapshot->'rating');
    end if;
  end if;
  v_state := jsonb_set(v_state, '{tournament,finishedAt}',
    to_jsonb(coalesce(v_state#>>'{tournament,finishedAt}', v_finished)));
  v_state := jsonb_set(v_state, '{_savedAt}', to_jsonb(greatest(
    floor(extract(epoch from clock_timestamp()) * 1000)::bigint,
    coalesce(ceil((v_state->>'_savedAt')::numeric)::bigint, 0) + 1)));
  update public.rooms set state = v_state where room_id = p_room_id;
  update public.tournaments set status = 'past' where id = p_tournament_id;
  return jsonb_build_object('result_id', v_result_id, 'state', v_state);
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
         where t.id = tr.tournament_id and t.status = 'past' and not t.is_monthly_final))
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
                 tr.tournament_id, t.card_art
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
             tr.tournament_id, t.card_art
        from public.tournament_result_players trp
        join public.tournament_results tr on tr.id = trp.result_id
        left join public.tournaments t on t.id = tr.tournament_id
       where trp.player_id = p_player_id
          or (trp.player_id is null and trp.name_key = v_key)
    )
    select json_build_object(
      'player', json_build_object('id', p_player_id, 'name', v_name, 'photo_url', v_photo),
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

create or replace function public.vp_tournament_results(p_tournament_id bigint)
returns table (place integer, name text, ko integer, points integer, player_id bigint, photo_url text,
               level integer, rank_key text)
language sql
stable
security definer
set search_path = public
as $$
  select trp.place, trp.name, trp.ko, (trp.points + trp.ko_pts) as points, p.id, p.photo_url, lv.level, lv.rank_key
    from public.tournament_result_players trp
    join public.tournament_results tr on tr.id = trp.result_id
    left join lateral (
      select pl.id, pl.photo_url from public.players pl
       where pl.id = trp.player_id
          or (trp.player_id is null and pl.name_key = trp.name_key)
       order by (pl.id = trp.player_id) desc nulls last
       limit 1
    ) p on true
    left join public.vp_xp_totals x on x.player_id = p.id
    left join lateral (
      select l.level, l.rank_key from public.vp_levels l
       where p.id is not null and l.xp_from <= coalesce(x.xp, 0)
       order by l.level desc limit 1
    ) lv on true
   where tr.tournament_id = p_tournament_id
     and exists (select 1 from public.tournaments t
                  where t.id = p_tournament_id and t.status = 'past')
   order by (trp.place is null), trp.place;
$$;

notify pgrst, 'reload schema';
