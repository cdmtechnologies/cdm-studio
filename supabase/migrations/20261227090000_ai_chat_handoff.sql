-- AI chat handoff for CDM Studio: lets a learner in the AI tutor ask for a person, and lets CDM
-- Partners see and answer that conversation. Nothing is kept for an ordinary tutor conversation --
-- a row here only exists once a session has asked for a human. Sessions are live-only: no history
-- keeps once a session goes stale (expires_at) or is closed. Partners reads/replies through
-- studio-control (its own Control Centre endpoint), never directly against these tables.
--
-- Studio has no organizations table (each learner is their own account), so this is simpler than
-- CDM ERP's version of the same feature: sessions are keyed by user_id alone.

create table if not exists public.chat_sessions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles(id) on delete cascade,
  status text not null default 'needs_human' check (status in ('needs_human', 'human_active', 'closed')),
  reason text check (reason is null or length(reason) <= 200),
  page text check (page is null or length(page) <= 200),
  started_at timestamptz not null default now(),
  last_activity_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '30 minutes'
);
create index if not exists chat_sessions_status_idx on public.chat_sessions (status, last_activity_at desc);
create index if not exists chat_sessions_user_idx on public.chat_sessions (user_id, started_at desc);

create table if not exists public.chat_messages (
  id bigint generated always as identity primary key,
  session_id uuid not null references public.chat_sessions(id) on delete cascade,
  sender text not null check (sender in ('ai', 'customer', 'human')),
  body text not null check (length(body) <= 4000),
  created_at timestamptz not null default now()
);
create index if not exists chat_messages_session_idx on public.chat_messages (session_id, id);

alter table public.chat_sessions enable row level security;
alter table public.chat_messages enable row level security;
-- No policies: only the service role (studio-tutor, studio-control) touches these. The learner's
-- browser goes through studio-tutor; CDM Partners goes through studio-control.
revoke all on public.chat_sessions, public.chat_messages from public, anon, authenticated;

create or replace function public.chat_start_session(p_user uuid, p_page text, p_reason text, p_history jsonb)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_id uuid;
  v_msg jsonb;
begin
  insert into chat_sessions (user_id, page, reason)
  values (p_user, left(nullif(p_page, ''), 200), left(nullif(p_reason, ''), 200))
  returning id into v_id;

  for v_msg in select * from jsonb_array_elements(coalesce(p_history, '[]'::jsonb)) loop
    insert into chat_messages (session_id, sender, body)
    values (
      v_id,
      case when (v_msg ->> 'role') = 'assistant' then 'ai' else 'customer' end,
      left(coalesce(v_msg ->> 'content', ''), 4000)
    );
  end loop;

  return v_id;
end;
$$;

create or replace function public.chat_add_message(p_session uuid, p_sender text, p_body text)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_status text;
  v_expires timestamptz;
begin
  if p_sender not in ('customer', 'human') then
    raise exception 'Unknown sender';
  end if;

  select status, expires_at into v_status, v_expires from chat_sessions where id = p_session for update;
  if not found then
    raise exception 'Session not found';
  end if;

  if v_status = 'closed' or v_expires < now() then
    update chat_sessions set status = 'closed' where id = p_session and status <> 'closed';
    raise exception 'This chat has ended. Please start a new one.';
  end if;

  insert into chat_messages (session_id, sender, body) values (p_session, p_sender, left(p_body, 4000));

  update chat_sessions
     set last_activity_at = now(),
         expires_at = now() + interval '30 minutes',
         status = case when p_sender = 'human' then 'human_active' else status end
   where id = p_session;
end;
$$;

create or replace function public.chat_poll(p_user uuid, p_session uuid, p_after_id bigint default 0)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_owner uuid;
  v_status text;
  v_expires timestamptz;
begin
  select user_id, status, expires_at into v_owner, v_status, v_expires
    from chat_sessions where id = p_session;

  if not found or v_owner <> p_user then
    raise exception 'Session not found';
  end if;

  if v_status <> 'closed' and v_expires < now() then
    update chat_sessions set status = 'closed' where id = p_session;
    v_status := 'closed';
  end if;

  return jsonb_build_object(
    'status', v_status,
    'expires_at', v_expires,
    'messages', coalesce((
      select jsonb_agg(jsonb_build_object('id', m.id, 'sender', m.sender, 'body', m.body, 'created_at', m.created_at) order by m.id)
        from chat_messages m where m.session_id = p_session and m.id > p_after_id
    ), '[]'::jsonb)
  );
end;
$$;

-- Partners-side list (email is enriched by studio-control, the same way its "payouts" action already
-- enriches user_id with email via auth.admin.getUserById -- this function only has profiles to join).
create or replace function public.cdm_control_chat_handoffs(p_status text default null)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(jsonb_agg(to_jsonb(x) order by x.last_activity_at desc), '[]'::jsonb) from (
    select s.id, s.user_id, p.name as user_name, s.status, s.reason, s.page, s.started_at, s.last_activity_at, s.expires_at
      from chat_sessions s
      join profiles p on p.id = s.user_id
     where p_status is null or p_status = '' or s.status = p_status
     order by s.last_activity_at desc
     limit 300
  ) x;
$$;

create or replace function public.cdm_control_chat_thread(p_session uuid)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select jsonb_build_object(
    'session', (
      select to_jsonb(s) from (
        select s.id, s.user_id, p.name as user_name, s.status, s.reason, s.page, s.started_at, s.last_activity_at, s.expires_at
          from chat_sessions s
          join profiles p on p.id = s.user_id
         where s.id = p_session
      ) s
    ),
    'messages', coalesce((
      select jsonb_agg(jsonb_build_object('id', m.id, 'sender', m.sender, 'body', m.body, 'created_at', m.created_at) order by m.id)
        from chat_messages m where m.session_id = p_session
    ), '[]'::jsonb)
  );
$$;

create or replace function public.cdm_control_chat_reply(p_session uuid, p_body text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
begin
  perform chat_add_message(p_session, 'human', p_body);
  return jsonb_build_object('id', p_session, 'status', 'human_active');
end;
$$;

revoke all on function public.chat_start_session(uuid, text, text, jsonb) from public, anon, authenticated;
revoke all on function public.chat_add_message(uuid, text, text) from public, anon, authenticated;
revoke all on function public.chat_poll(uuid, uuid, bigint) from public, anon, authenticated;
revoke all on function public.cdm_control_chat_handoffs(text) from public, anon, authenticated;
revoke all on function public.cdm_control_chat_thread(uuid) from public, anon, authenticated;
revoke all on function public.cdm_control_chat_reply(uuid, text) from public, anon, authenticated;

grant execute on function public.chat_start_session(uuid, text, text, jsonb) to service_role;
grant execute on function public.chat_add_message(uuid, text, text) to service_role;
grant execute on function public.chat_poll(uuid, uuid, bigint) to service_role;
grant execute on function public.cdm_control_chat_handoffs(text) to service_role;
grant execute on function public.cdm_control_chat_thread(uuid) to service_role;
grant execute on function public.cdm_control_chat_reply(uuid, text) to service_role;

NOTIFY pgrst, 'reload schema';
