begin;

alter table public.dashboard_polls
  add column started_at timestamptz,
  add column paused_at timestamptz,
  add check (paused_at is null or started_at is not null);

-- Existing polls were already published by registration; do not interrupt them.
update public.dashboard_polls set started_at = created_at;

drop index public.dashboard_polls_open_order;
create index dashboard_polls_active_order on public.dashboard_polls (started_at, id)
  where started_at is not null and paused_at is null and closed_at is null;

create or replace function public.get_pending_dashboard_poll(p_skipped_poll_ids uuid[])
returns table (id uuid, question text, options text[])
language sql
stable
security definer
set search_path = ''
as $$
  select p.id, p.question, p.options
  from public.dashboard_polls p
  where p.started_at is not null and p.paused_at is null and p.closed_at is null
    and array_position(p_skipped_poll_ids, p.id) is null
    and exists (
      select 1 from public.profiles leader
      where leader.user_id = (select auth.uid()) and leader.role = 'leader'
        and not coalesce(leader.is_admin, false) and leader.resigned_at is null
    )
    and not exists (
      select 1 from public.dashboard_poll_votes v
      where v.poll_id = p.id and v.user_id = (select auth.uid())
    )
  order by p.started_at, p.id
  limit 1;
$$;

create or replace function public.submit_dashboard_poll_vote(p_poll_id uuid, p_option_index integer, p_revision integer)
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
    where user_id = voter and role = 'leader' and not coalesce(is_admin, false) and resigned_at is null
  ) then raise exception 'Voting requires a leader account' using errcode = '42501'; end if;

  select * into poll from public.dashboard_polls where id = p_poll_id for share;
  if not found or poll.closed_at is not null then return 'closed'; end if;
  if poll.started_at is null or poll.paused_at is not null then return 'inactive'; end if;
  if poll.revision is distinct from p_revision then return 'updated'; end if;
  if p_option_index is null or p_option_index not between 1 and cardinality(poll.options) then return 'invalid_option'; end if;

  insert into public.dashboard_poll_votes (poll_id, user_id, option_index)
  values (p_poll_id, voter, p_option_index)
  on conflict (poll_id, user_id) do nothing;
  if found then return 'recorded'; end if;
  return 'already_voted';
end;
$$;

create or replace function public.can_access_dashboard_poll_image(p_path text, p_action text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  with linked_polls as (
    select started_at, paused_at, closed_at from public.dashboard_polls where image_path = p_path
    union all
    select poll.started_at, poll.paused_at, poll.closed_at from public.dashboard_poll_option_images image
    join public.dashboard_polls poll on poll.id = image.poll_id
    where image.image_path = p_path
  )
  select exists (
    select 1 from public.profiles p
    where p.user_id = (select auth.uid()) and p.resigned_at is null
      and case
        when p.role = 'admin' or coalesce(p.is_admin, false) then
          case p_action
            when 'read' then split_part(p_path, '/', 1) = p.user_id::text or exists (select 1 from linked_polls)
            when 'upload' then
              p_path ~ ('^' || p.user_id::text || '/[0-9a-f-]{36}[.]webp$') and not exists (select 1 from linked_polls)
            when 'delete' then split_part(p_path, '/', 1) = p.user_id::text and not exists (select 1 from linked_polls)
            else false
          end
        when p.role = 'leader' then p_action = 'read' and exists (
          select 1 from linked_polls where started_at is not null and paused_at is null and closed_at is null
        )
        else false
      end
  );
$$;

create or replace function public.broadcast_dashboard_poll_change()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  is_live boolean := new.started_at is not null and new.paused_at is null and new.closed_at is null;
  was_live boolean := false;
begin
  if tg_op = 'UPDATE' then
    was_live := old.started_at is not null and old.paused_at is null and old.closed_at is null;
    if is_live = was_live and (not is_live or new.revision = old.revision) then return null; end if;
  elsif not is_live then
    return null;
  end if;
  perform realtime.send('{}'::jsonb, 'polls_changed', 'dashboard-polls', true);
  return null;
end;
$$;

drop trigger dashboard_polls_broadcast_change on public.dashboard_polls;
create trigger dashboard_polls_broadcast_change
  after insert or update of started_at, paused_at, closed_at, revision on public.dashboard_polls
  for each row execute function public.broadcast_dashboard_poll_change();

create function public.admin_save_dashboard_poll_draft(
  p_question text, p_options text[], p_option_image_paths text[], p_image_path text, p_source_poll_id uuid
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare new_id uuid;
begin
  new_id := public.admin_create_dashboard_poll(p_question, p_options);
  perform public.set_dashboard_poll_draft_images(new_id, coalesce(p_source_poll_id, new_id), cardinality(p_options), p_option_image_paths, p_image_path);
  return new_id;
end;
$$;

create function public.admin_set_dashboard_poll_running(p_poll_id uuid, p_running boolean)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare poll public.dashboard_polls%rowtype;
begin
  if not exists (
    select 1 from public.profiles
    where user_id = auth.uid() and (role = 'admin' or coalesce(is_admin, false)) and resigned_at is null
  ) then raise exception 'Administrator access required' using errcode = '42501'; end if;
  if p_running is null then raise exception 'Running state required' using errcode = '22023'; end if;

  select * into poll from public.dashboard_polls where id = p_poll_id for update;
  if not found or poll.closed_at is not null then return 'closed'; end if;

  if p_running then
    if poll.started_at is not null and poll.paused_at is null then return 'unchanged'; end if;
    update public.dashboard_polls set started_at = coalesce(started_at, now()), paused_at = null where id = p_poll_id;
  else
    if poll.started_at is null or poll.paused_at is not null then return 'unchanged'; end if;
    update public.dashboard_polls set paused_at = now() where id = p_poll_id;
  end if;
  return 'saved';
end;
$$;

create function public.admin_list_dashboard_polls_for_management()
returns table (id uuid, question text, options text[], created_at timestamptz, closed_at timestamptz,
  counts integer[], image_path text, option_image_paths text[], revision integer, state text)
language sql
stable
security definer
set search_path = ''
as $$
  select p.*, case when poll.closed_at is not null then 'closed'
                   when poll.started_at is null then 'draft'
                   when poll.paused_at is not null then 'paused' else 'running' end
  from public.admin_list_dashboard_polls_for_editing() p
  join public.dashboard_polls poll on poll.id = p.id
  order by (p.closed_at is null) desc, p.created_at desc, p.id desc;
$$;

revoke execute on function public.admin_save_dashboard_poll_draft(text, text[], text[], text, uuid),
  public.admin_set_dashboard_poll_running(uuid, boolean), public.admin_list_dashboard_polls_for_management() from public, anon;
grant execute on function public.admin_save_dashboard_poll_draft(text, text[], text[], text, uuid),
  public.admin_set_dashboard_poll_running(uuid, boolean), public.admin_list_dashboard_polls_for_management() to authenticated;

notify pgrst, 'reload schema';

commit;
