begin;

create policy dashboard_polls_broadcast_read
  on realtime.messages for select to authenticated
  using (
    (select realtime.topic()) = 'dashboard-polls'
    and extension = 'broadcast'
    and exists (
      select 1 from public.profiles
      where user_id = (select auth.uid()) and role = 'leader'
        and not coalesce(is_admin, false) and resigned_at is null
    )
  );

create function public.broadcast_dashboard_poll_change()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op = 'UPDATE' then
    if new.closed_at is not distinct from old.closed_at then return null; end if;
  end if;
  -- Send only an invalidation. The pending-poll RPC still decides what each leader can see.
  perform realtime.send('{}'::jsonb, 'polls_changed', 'dashboard-polls', true);
  return null;
end;
$$;

revoke all on function public.broadcast_dashboard_poll_change() from public, anon, authenticated;

create trigger dashboard_polls_broadcast_change
  after insert or update of closed_at on public.dashboard_polls
  for each row execute function public.broadcast_dashboard_poll_change();

create function public.get_pending_dashboard_poll(p_skipped_poll_ids uuid[])
returns table (id uuid, question text, options text[])
language sql
stable
security definer
set search_path = ''
as $$
  select p.id, p.question, p.options
  from public.dashboard_polls p
  where p.closed_at is null
    and array_position(p_skipped_poll_ids, p.id) is null
    and exists (
      select 1 from public.profiles leader
      where leader.user_id = (select auth.uid())
        and leader.role = 'leader'
        and not coalesce(leader.is_admin, false)
        and leader.resigned_at is null
    )
    and not exists (
      select 1 from public.dashboard_poll_votes v
      where v.poll_id = p.id and v.user_id = (select auth.uid())
    )
  order by p.created_at, p.id
  limit 1;
$$;

revoke execute on function public.get_pending_dashboard_poll(uuid[]) from public, anon;
grant execute on function public.get_pending_dashboard_poll(uuid[]) to authenticated;

-- Keep the already-deployed client working until its tab reloads.
create or replace function public.get_pending_dashboard_poll()
returns table (id uuid, question text, options text[])
language sql
stable
security definer
set search_path = ''
as $$
  select * from public.get_pending_dashboard_poll('{}'::uuid[]);
$$;

notify pgrst, 'reload schema';

commit;
