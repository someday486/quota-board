begin;

create table public.dashboard_poll_option_images (
  poll_id uuid not null references public.dashboard_polls(id) on delete cascade,
  option_index integer not null check (option_index between 1 and 8),
  image_path text not null unique,
  primary key (poll_id, option_index)
);

alter table public.dashboard_poll_option_images enable row level security;
revoke all on public.dashboard_poll_option_images from public, anon, authenticated;

create or replace function public.can_access_dashboard_poll_image(p_path text, p_action text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  with linked_polls as (
    select closed_at from public.dashboard_polls where image_path = p_path
    union all
    select poll.closed_at from public.dashboard_poll_option_images image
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
        when p.role = 'leader' then p_action = 'read' and exists (select 1 from linked_polls where closed_at is null)
        else false
      end
  );
$$;

create function public.admin_create_dashboard_poll(p_question text, p_options text[], p_option_image_paths text[])
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  new_id uuid;
  attachment text;
begin
  new_id := public.admin_create_dashboard_poll(p_question, p_options);

  if array_ndims(p_option_image_paths) is distinct from 1
    or array_lower(p_option_image_paths, 1) is distinct from 1
    or cardinality(p_option_image_paths) <> cardinality(p_options)
  then
    raise exception 'Image positions must match the poll options' using errcode = '22023';
  end if;

  foreach attachment in array p_option_image_paths loop
    if attachment is null then continue; end if;
    if not public.can_access_dashboard_poll_image(attachment, 'upload') then
      raise exception 'Image attachment is not available' using errcode = '42501';
    end if;
    if not exists (select 1 from storage.objects where bucket_id = 'dashboard-poll-images' and name = attachment) then
      raise exception 'Image attachment was not uploaded' using errcode = '22023';
    end if;
  end loop;

  insert into public.dashboard_poll_option_images (poll_id, option_index, image_path)
  select new_id, option_index::integer, image_path
  from unnest(p_option_image_paths) with ordinality as image(image_path, option_index)
  where image_path is not null;
  return new_id;
end;
$$;

create function public.dashboard_poll_option_image_paths(p_poll_id uuid, p_option_count integer)
returns text[]
language sql
stable
set search_path = ''
as $$
  select case when count(image.image_path) > 0 then array_agg(image.image_path order by position.i) end
  from generate_series(1, p_option_count) as position(i)
  left join public.dashboard_poll_option_images image on image.poll_id = p_poll_id and image.option_index = position.i;
$$;

create function public.admin_list_dashboard_polls_with_option_images()
returns table (id uuid, question text, options text[], created_at timestamptz, closed_at timestamptz,
  counts integer[], image_path text, option_image_paths text[])
language sql
stable
security definer
set search_path = ''
as $$
  select p.*, public.dashboard_poll_option_image_paths(p.id, cardinality(p.options))
  from public.admin_list_dashboard_polls_with_images() p
  order by (p.closed_at is null) desc, p.created_at desc, p.id desc;
$$;

create function public.get_pending_dashboard_poll_with_option_images(p_skipped_poll_ids uuid[])
returns table (id uuid, question text, options text[], image_path text, option_image_paths text[])
language sql
stable
security definer
set search_path = ''
as $$
  select p.*, public.dashboard_poll_option_image_paths(p.id, cardinality(p.options))
  from public.get_pending_dashboard_poll_with_image(p_skipped_poll_ids) p;
$$;

revoke execute on function public.dashboard_poll_option_image_paths(uuid, integer) from public, anon, authenticated;
revoke execute on function public.admin_create_dashboard_poll(text, text[], text[]),
  public.admin_list_dashboard_polls_with_option_images(), public.get_pending_dashboard_poll_with_option_images(uuid[]) from public, anon;
grant execute on function public.admin_create_dashboard_poll(text, text[], text[]),
  public.admin_list_dashboard_polls_with_option_images(), public.get_pending_dashboard_poll_with_option_images(uuid[]) to authenticated;

notify pgrst, 'reload schema';

commit;
