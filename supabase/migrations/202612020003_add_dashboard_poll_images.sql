begin;

alter table public.dashboard_polls add column image_path text unique;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('dashboard-poll-images', 'dashboard-poll-images', false, 524288, array['image/webp']);

create function public.can_access_dashboard_poll_image(p_path text, p_action text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.profiles p
    where p.user_id = (select auth.uid()) and p.resigned_at is null
      and case
        when p.role = 'admin' or coalesce(p.is_admin, false) then
          case p_action
            when 'read' then
              split_part(p_path, '/', 1) = p.user_id::text
              or exists (select 1 from public.dashboard_polls where image_path = p_path)
            when 'upload' then
              p_path ~ ('^' || p.user_id::text || '/[0-9a-f-]{36}[.]webp$')
            when 'delete' then
              split_part(p_path, '/', 1) = p.user_id::text
              and not exists (select 1 from public.dashboard_polls where image_path = p_path)
            else false
          end
        when p.role = 'leader' then
          p_action = 'read' and exists (
            select 1 from public.dashboard_polls poll
            where poll.image_path = p_path and poll.closed_at is null
          )
        else false
      end
  );
$$;

revoke execute on function public.can_access_dashboard_poll_image(text, text) from public, anon;
grant execute on function public.can_access_dashboard_poll_image(text, text) to authenticated;

create policy dashboard_poll_images_read
  on storage.objects for select to authenticated
  using (bucket_id = 'dashboard-poll-images' and public.can_access_dashboard_poll_image(name, 'read'));

create policy dashboard_poll_images_upload
  on storage.objects for insert to authenticated
  with check (bucket_id = 'dashboard-poll-images' and public.can_access_dashboard_poll_image(name, 'upload'));

create policy dashboard_poll_images_delete_unattached
  on storage.objects for delete to authenticated
  using (bucket_id = 'dashboard-poll-images' and public.can_access_dashboard_poll_image(name, 'delete'));

create function public.admin_create_dashboard_poll(p_question text, p_options text[], p_image_path text)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  new_id uuid;
begin
  if not public.can_access_dashboard_poll_image(p_image_path, 'upload') then
    raise exception 'Image attachment is not available' using errcode = '42501';
  end if;

  if not exists (
    select 1 from storage.objects where bucket_id = 'dashboard-poll-images' and name = p_image_path
  ) then
    raise exception 'Image attachment was not uploaded' using errcode = '22023';
  end if;

  new_id := public.admin_create_dashboard_poll(p_question, p_options);
  -- The insert's Realtime signal is delivered after commit, with this attachment already linked.
  update public.dashboard_polls set image_path = p_image_path where id = new_id;
  return new_id;
end;
$$;

create function public.admin_list_dashboard_polls_with_images()
returns table (id uuid, question text, options text[], created_at timestamptz, closed_at timestamptz, counts integer[], image_path text)
language sql
stable
security definer
set search_path = ''
as $$
  select p.id, p.question, p.options, p.created_at, p.closed_at, p.counts, poll.image_path
  from public.admin_list_dashboard_polls() p
  join public.dashboard_polls poll on poll.id = p.id
  order by (p.closed_at is null) desc, p.created_at desc, p.id desc;
$$;

create function public.get_pending_dashboard_poll_with_image(p_skipped_poll_ids uuid[])
returns table (id uuid, question text, options text[], image_path text)
language sql
stable
security definer
set search_path = ''
as $$
  select p.id, p.question, p.options, poll.image_path
  from public.get_pending_dashboard_poll(p_skipped_poll_ids) p
  join public.dashboard_polls poll on poll.id = p.id;
$$;

revoke execute on function public.admin_create_dashboard_poll(text, text[], text),
  public.admin_list_dashboard_polls_with_images(), public.get_pending_dashboard_poll_with_image(uuid[]) from public, anon;
grant execute on function public.admin_create_dashboard_poll(text, text[], text),
  public.admin_list_dashboard_polls_with_images(), public.get_pending_dashboard_poll_with_image(uuid[]) to authenticated;

notify pgrst, 'reload schema';

commit;
