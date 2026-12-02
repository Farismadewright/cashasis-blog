-- VSL watch tracking for cashasis.com/watch/?c=<GHL contact id>
-- Style matches the ai_* tables in wright-property-data: text GHL ids, RLS on,
-- no policies (only the service role / security-definer RPC can touch the data).
-- Stores a GHL contact id and playback events only. No name, phone, email or address.

create table if not exists public.ai_watch_sessions (
  session_id            uuid primary key,                       -- random per page load, made in the browser
  ghl_location_id       text not null default 'O3BfhO3fUHCu0LXCtV7e',
  ghl_contact_id        text,                                   -- null = opened /watch with no ?c= (anonymous)
  is_test               boolean not null default false,         -- contact id starts with test-
  is_bot                boolean not null default false,         -- link previewers / crawlers
  video_variant         text check (video_variant in ('9x16','16x9')),
  device_class          text,                                   -- mobile | tablet | desktop | bot | unknown
  ip_hash               text,                                   -- salted per-day hash, rate limiting only
  first_view_at         timestamptz not null default now(),
  last_seen_at          timestamptz not null default now(),
  first_play_at         timestamptz,
  duration_seconds      numeric(8,2),
  max_position_seconds  numeric(8,2) not null default 0,        -- furthest point reached by playing
  max_percent           numeric(5,2) not null default 0,        -- same, as % of the video
  watched_percent       numeric(5,2) not null default 0,        -- % of the video actually played (skipped parts don't count)
  total_seconds_watched numeric(8,2) not null default 0,        -- seconds actually played (skips not counted)
  completed             boolean not null default false,
  event_count           integer not null default 0
);

create table if not exists public.ai_watch_events (
  event_id         bigint generated always as identity primary key,
  session_id       uuid not null references public.ai_watch_sessions(session_id) on delete cascade,
  ghl_contact_id   text,
  event_type       text not null check (event_type in
                     ('view','play','pause','milestone_25','milestone_50','milestone_75','milestone_100')),
  percent          numeric(5,2),
  position_seconds numeric(8,2),
  total_seconds    numeric(8,2),
  occurred_at      timestamptz not null default now()
);

alter table public.ai_watch_sessions add column if not exists watched_percent numeric(5,2) not null default 0;

-- each of these happens once per session
create unique index if not exists ai_watch_events_once_per_session
  on public.ai_watch_events (session_id, event_type)
  where event_type in ('view','milestone_25','milestone_50','milestone_75','milestone_100');

create index if not exists ai_watch_events_contact_idx on public.ai_watch_events (ghl_contact_id, occurred_at desc);
create index if not exists ai_watch_sessions_contact_idx on public.ai_watch_sessions (ghl_contact_id, last_seen_at desc);
create index if not exists ai_watch_sessions_ip_idx on public.ai_watch_sessions (ip_hash, first_view_at desc);

alter table public.ai_watch_sessions enable row level security;
alter table public.ai_watch_events   enable row level security;
revoke all on public.ai_watch_sessions, public.ai_watch_events from anon, authenticated;

-- Who watched how much (one row per contact). Real contacts only: no bots, no anonymous visits.
drop view if exists public.ai_watch_summary;
create view public.ai_watch_summary with (security_invoker = true) as
select
  s.ghl_contact_id,
  s.ghl_location_id,
  bool_or(s.is_test)                                   as is_test,
  count(*)                                             as sessions,
  min(s.first_view_at)                                 as first_view_at,
  max(s.last_seen_at)                                  as last_view_at,
  bool_or(s.first_play_at is not null)                 as pressed_play,
  max(s.watched_percent)                               as watched_percent,   -- best single session
  max(s.max_percent)                                   as furthest_percent,  -- furthest point reached
  round(sum(s.total_seconds_watched), 1)               as total_seconds_watched,
  max(s.duration_seconds)                              as video_seconds,
  bool_or(s.completed)                                 as completed,
  array_agg(distinct s.video_variant) filter (where s.video_variant is not null) as variants,
  array_agg(distinct s.device_class)  filter (where s.device_class is not null)  as devices
from public.ai_watch_sessions s
where s.ghl_contact_id is not null and not s.is_bot
group by s.ghl_contact_id, s.ghl_location_id;
revoke all on public.ai_watch_summary from anon, authenticated;

-- Single entry point used by the watch-track edge function (service role only).
create or replace function public.ai_watch_ingest(p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_sid     uuid        := (p->>'sid')::uuid;
  v_contact text        := nullif(p->>'c','');
  v_event   text        := p->>'e';
  v_dur     numeric     := least(greatest(coalesce((p->>'dur')::numeric, 0), 0), 14400);
  v_pos     numeric     := least(greatest(coalesce((p->>'pos')::numeric, 0), 0), 14400);
  v_secs    numeric     := least(greatest(coalesce((p->>'secs')::numeric, 0), 0), 14400);
  v_cov     numeric     := least(greatest(coalesce((p->>'cov')::numeric, 0), 0), 100);
  v_variant text        := nullif(p->>'v','');
  v_ip      text        := nullif(p->>'ip','');
  v_ua      text        := coalesce(nullif(p->>'ua',''),'unknown');
  v_bot     boolean     := (v_ua = 'bot');
  v_test    boolean     := coalesce(v_contact like 'test-%', false);
  s         public.ai_watch_sessions%rowtype;
  v_age     numeric;
  v_pct     numeric;
  v_new     text[]      := '{}';
  v_ms      int;
  v_need    numeric;
  v_ins     int;
begin
  select * into s from ai_watch_sessions where session_id = v_sid;
  if not found then
    -- rate limits on new sessions: 120 per IP-hash per hour, 40 per contact per hour
    if v_ip is not null and (select count(*) from ai_watch_sessions
         where ip_hash = v_ip and first_view_at > now() - interval '1 hour') >= 120 then
      return jsonb_build_object('ok', false, 'reason', 'rate');
    end if;
    if v_contact is not null and (select count(*) from ai_watch_sessions
         where ghl_contact_id = v_contact and first_view_at > now() - interval '1 hour') >= 40 then
      return jsonb_build_object('ok', false, 'reason', 'rate');
    end if;
    insert into ai_watch_sessions (session_id, ghl_contact_id, is_test, is_bot, video_variant, device_class, ip_hash)
    values (v_sid, v_contact, v_test, v_bot, v_variant, v_ua, v_ip)
    returning * into s;
  else
    -- a session can't change who it belongs to
    if s.ghl_contact_id is distinct from v_contact then
      return jsonb_build_object('ok', false, 'reason', 'mismatch');
    end if;
    if s.event_count >= 300 then
      return jsonb_build_object('ok', false, 'reason', 'rate');
    end if;
  end if;

  -- sanity: can't have watched more seconds than the session has existed (+ small slack)
  v_age  := extract(epoch from (now() - s.first_view_at)) + 10;
  v_secs := least(v_secs, v_age);
  v_pos  := case when v_dur > 0 then least(v_pos, v_dur) else v_pos end;
  v_pct  := case when v_dur > 0 then round(least(100, 100 * v_pos / v_dur), 2) else 0 end;
  -- skipped parts don't count: watched % can't exceed furthest point + 1%, nor what the elapsed time allows
  v_cov  := least(v_cov, v_pct + 1);
  if v_dur > 0 then v_cov := least(v_cov, 100 * v_age / v_dur); end if;

  update ai_watch_sessions set
    last_seen_at          = now(),
    video_variant         = coalesce(v_variant, video_variant),
    duration_seconds      = case when v_dur > 0 then v_dur else duration_seconds end,
    max_position_seconds  = greatest(max_position_seconds, v_pos),
    max_percent           = greatest(max_percent, v_pct),
    watched_percent       = greatest(watched_percent, round(v_cov, 2)),
    total_seconds_watched = greatest(total_seconds_watched, v_secs),
    first_play_at         = case when v_event = 'play' then coalesce(first_play_at, now()) else first_play_at end,
    completed             = completed or (v_event = 'milestone_100' and v_cov >= 95),
    event_count           = event_count + 1
  where session_id = v_sid
  returning * into s;

  -- store the event (heartbeats only update the session row)
  if v_event in ('view','play','pause','milestone_25','milestone_50','milestone_75','milestone_100') then
    -- a milestone is only recorded if the session actually watched that much (95% counts as finished)
    if v_event like 'milestone_%' then
      v_ms := substring(v_event from 11)::int;
      v_need := case when v_ms = 100 then 95 else v_ms end;
      if s.watched_percent < v_need then
        return jsonb_build_object('ok', true, 'new_milestones', '[]'::jsonb);
      end if;
    end if;
    insert into ai_watch_events (session_id, ghl_contact_id, event_type, percent, position_seconds, total_seconds)
    values (v_sid, v_contact, v_event, s.watched_percent, s.max_position_seconds, s.total_seconds_watched)
    on conflict do nothing;
    get diagnostics v_ins = row_count;
    if v_ins = 1 and v_event like 'milestone_%' then v_new := array[v_event]; end if;
  end if;

  return jsonb_build_object('ok', true, 'new_milestones', to_jsonb(v_new),
                            'contact', v_contact, 'is_test', v_test, 'is_bot', v_bot);
end;
$$;
revoke all on function public.ai_watch_ingest(jsonb) from public, anon, authenticated;
grant execute on function public.ai_watch_ingest(jsonb) to service_role;
