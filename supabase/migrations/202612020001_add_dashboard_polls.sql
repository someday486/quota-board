begin;

create table public.dashboard_polls (
  id uuid primary key default gen_random_uuid(),
  question text not null check (char_length(btrim(question)) between 1 and 200),
  options text[] not null check (cardinality(options) between 2 and 8),
  created_at timestamptz not null default now(),
  created_by uuid not null,
  closed_at timestamptz
);

create table public.dashboard_poll_votes (
  poll_id uuid not null references public.dashboard_polls(id) on delete cascade,
  user_id uuid not null,
  option_index integer not null check (option_index between 1 and 8),
  primary key (poll_id, user_id)
);

alter table public.dashboard_polls enable row level security;
alter table public.dashboard_poll_votes enable row level security;
revoke all on public.dashboard_polls, public.dashboard_poll_votes from public, anon, authenticated;
create index dashboard_polls_open_order on public.dashboard_polls (created_at, id) where closed_at is null;

create function public.get_pending_dashboard_poll()
returns table (id uuid, question text, options text[])
language sql
stable
security definer
set search_path = ''
as $$
  select p.id, p.question, p.options
  from public.dashboard_polls p
  where p.closed_at is null
    and exists (
      select 1 from public.profiles leader
      where leader.user_id = auth.uid()
        and leader.role = 'leader'
        and not coalesce(leader.is_admin, false)
        and leader.resigned_at is null
    )
    and not exists (
      select 1 from public.dashboard_poll_votes v
      where v.poll_id = p.id and v.user_id = auth.uid()
    )
  order by p.created_at, p.id
  limit 1;
$$;

create function public.submit_dashboard_poll_vote(p_poll_id uuid, p_option_index integer)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  voter uuid := auth.uid();
  poll public.dashboard_polls%rowtype;
begin
  if not exists (
    select 1 from public.profiles
    where user_id = voter and role = 'leader'
      and not coalesce(is_admin, false) and resigned_at is null
  ) then
    raise exception 'Voting requires a leader account' using errcode = '42501';
  end if;

  -- A close must wait for an in-flight vote, and vice versa.
  select * into poll from public.dashboard_polls where id = p_poll_id for share;
  if not found or poll.closed_at is not null then
    return 'closed';
  end if;
  if p_option_index is null or p_option_index not between 1 and cardinality(poll.options) then
    return 'invalid_option';
  end if;

  insert into public.dashboard_poll_votes (poll_id, user_id, option_index)
  values (p_poll_id, voter, p_option_index)
  on conflict (poll_id, user_id) do nothing;
  if found then return 'recorded'; end if;
  return 'already_voted';
end;
$$;

create function public.admin_list_dashboard_polls()
returns table (id uuid, question text, options text[], created_at timestamptz, closed_at timestamptz, counts integer[])
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if not exists (
    select 1 from public.profiles
    where user_id = auth.uid() and (role = 'admin' or coalesce(is_admin, false)) and resigned_at is null
  ) then
    raise exception 'Administrator access required' using errcode = '42501';
  end if;

  return query
  select p.id, p.question, p.options, p.created_at, p.closed_at,
    array(
      select coalesce(n.total, 0)::integer
      from generate_subscripts(p.options, 1) as option_number(i)
      left join (
        select v.option_index, count(*) as total
        from public.dashboard_poll_votes v
        where v.poll_id = p.id
        group by v.option_index
      ) n on n.option_index = option_number.i
      order by option_number.i
    )
  from public.dashboard_polls p
  order by (p.closed_at is null) desc, p.created_at desc, p.id desc
  limit 50;
end;
$$;

create function public.admin_create_dashboard_poll(p_question text, p_options text[])
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  new_id uuid;
  cleaned_options text[];
begin
  if not exists (
    select 1 from public.profiles
    where user_id = auth.uid() and (role = 'admin' or coalesce(is_admin, false)) and resigned_at is null
  ) then
    raise exception 'Administrator access required' using errcode = '42501';
  end if;

  if p_question is null or char_length(btrim(p_question)) not between 1 and 200
    or p_options is null or array_ndims(p_options) is distinct from 1
    or cardinality(p_options) not between 2 and 8
    or exists (select 1 from unnest(p_options) as o(label) where label is null or char_length(btrim(label)) not between 1 and 80)
    or (select count(distinct lower(btrim(label))) from unnest(p_options) as o(label)) <> cardinality(p_options)
  then
    raise exception 'Invalid poll question or options' using errcode = '22023';
  end if;

  select array_agg(btrim(label) order by ord) into cleaned_options
  from unnest(p_options) with ordinality as o(label, ord);

  insert into public.dashboard_polls (question, options, created_by)
  values (btrim(p_question), cleaned_options, auth.uid())
  returning id into new_id;
  return new_id;
end;
$$;

create function public.admin_close_dashboard_poll(p_poll_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not exists (
    select 1 from public.profiles
    where user_id = auth.uid() and (role = 'admin' or coalesce(is_admin, false)) and resigned_at is null
  ) then
    raise exception 'Administrator access required' using errcode = '42501';
  end if;

  update public.dashboard_polls set closed_at = now()
  where id = p_poll_id and closed_at is null;
end;
$$;

revoke execute on function public.get_pending_dashboard_poll(), public.submit_dashboard_poll_vote(uuid, integer),
  public.admin_list_dashboard_polls(), public.admin_create_dashboard_poll(text, text[]),
  public.admin_close_dashboard_poll(uuid) from public, anon;
grant execute on function public.get_pending_dashboard_poll(), public.submit_dashboard_poll_vote(uuid, integer),
  public.admin_list_dashboard_polls(), public.admin_create_dashboard_poll(text, text[]),
  public.admin_close_dashboard_poll(uuid) to authenticated;

commit;
