begin;

alter table public.dashboard_polls
  add column revision integer not null default 0,
  drop constraint dashboard_polls_image_path_key;
create index dashboard_polls_image_path_idx on public.dashboard_polls (image_path) where image_path is not null;

alter table public.dashboard_poll_option_images
  drop constraint dashboard_poll_option_images_image_path_key,
  add unique (poll_id, image_path);
create index dashboard_poll_option_images_image_path_idx on public.dashboard_poll_option_images (image_path);

create function public.set_dashboard_poll_draft_images(
  p_poll_id uuid, p_source_poll_id uuid, p_option_count integer, p_option_image_paths text[], p_image_path text
)
returns void
language plpgsql
set search_path = ''
as $$
declare
  attachment text;
begin
  if array_ndims(p_option_image_paths) is distinct from 1
    or array_lower(p_option_image_paths, 1) is distinct from 1
    or cardinality(p_option_image_paths) <> p_option_count
  then
    raise exception 'Image positions must match the poll options' using errcode = '22023';
  end if;

  if p_source_poll_id is distinct from p_poll_id then
    perform 1 from public.dashboard_polls where id = p_source_poll_id for share;
    if not found then raise exception 'Source poll was not found' using errcode = '22023'; end if;
  end if;

  foreach attachment in array array_append(p_option_image_paths, p_image_path) loop
    if attachment is null then continue; end if;
    if exists (select 1 from public.dashboard_polls where id = p_source_poll_id and image_path = attachment)
      or exists (select 1 from public.dashboard_poll_option_images where poll_id = p_source_poll_id and image_path = attachment)
    then continue; end if;

    if not public.can_access_dashboard_poll_image(attachment, 'upload') then
      raise exception 'Image attachment is not available' using errcode = '42501';
    end if;
    if not exists (select 1 from storage.objects where bucket_id = 'dashboard-poll-images' and name = attachment) then
      raise exception 'Image attachment was not uploaded' using errcode = '22023';
    end if;
  end loop;

  update public.dashboard_polls set image_path = p_image_path where id = p_poll_id;
  delete from public.dashboard_poll_option_images where poll_id = p_poll_id;
  insert into public.dashboard_poll_option_images (poll_id, option_index, image_path)
  select p_poll_id, position::integer, path
  from unnest(p_option_image_paths) with ordinality as image(path, position)
  where path is not null;
end;
$$;

create function public.admin_create_dashboard_poll_from_template(
  p_source_poll_id uuid, p_question text, p_options text[], p_option_image_paths text[], p_image_path text
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare new_id uuid;
begin
  new_id := public.admin_create_dashboard_poll(p_question, p_options);
  perform public.set_dashboard_poll_draft_images(new_id, p_source_poll_id, cardinality(p_options), p_option_image_paths, p_image_path);
  return new_id;
end;
$$;

create function public.admin_update_dashboard_poll(
  p_poll_id uuid, p_expected_revision integer, p_question text, p_options text[], p_option_image_paths text[], p_image_path text
)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  poll public.dashboard_polls%rowtype;
  cleaned_options text[];
begin
  if not exists (
    select 1 from public.profiles
    where user_id = auth.uid() and (role = 'admin' or coalesce(is_admin, false)) and resigned_at is null
  ) then raise exception 'Administrator access required' using errcode = '42501'; end if;

  -- Serialize edits with both voting and closing.
  select * into poll from public.dashboard_polls where id = p_poll_id for update;
  if not found or poll.closed_at is not null then return 'closed'; end if;
  if exists (select 1 from public.dashboard_poll_votes where poll_id = p_poll_id) then return 'has_votes'; end if;
  if poll.revision is distinct from p_expected_revision then return 'updated_elsewhere'; end if;

  if p_question is null or char_length(btrim(p_question)) not between 1 and 200
    or p_options is null or array_ndims(p_options) is distinct from 1
    or cardinality(p_options) not between 2 and 8
    or exists (select 1 from unnest(p_options) as o(label) where label is null or char_length(btrim(label)) not between 1 and 80)
    or (select count(distinct lower(btrim(label))) from unnest(p_options) as o(label)) <> cardinality(p_options)
  then raise exception 'Invalid poll question or options' using errcode = '22023'; end if;

  select array_agg(btrim(label) order by ord) into cleaned_options
  from unnest(p_options) with ordinality as o(label, ord);

  perform public.set_dashboard_poll_draft_images(p_poll_id, p_poll_id, cardinality(p_options), p_option_image_paths, p_image_path);
  update public.dashboard_polls set question = btrim(p_question), options = cleaned_options, revision = poll.revision + 1
  where id = p_poll_id;
  return 'saved';
end;
$$;

create function public.submit_dashboard_poll_vote(p_poll_id uuid, p_option_index integer, p_revision integer)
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
  if poll.revision is distinct from p_revision then return 'updated'; end if;
  if p_option_index is null or p_option_index not between 1 and cardinality(poll.options) then return 'invalid_option'; end if;

  insert into public.dashboard_poll_votes (poll_id, user_id, option_index)
  values (p_poll_id, voter, p_option_index)
  on conflict (poll_id, user_id) do nothing;
  if found then return 'recorded'; end if;
  return 'already_voted';
end;
$$;

-- Older tabs may still vote on unedited polls, but never on a stale set of choices.
create or replace function public.submit_dashboard_poll_vote(p_poll_id uuid, p_option_index integer)
returns text
language sql
security definer
set search_path = ''
as $$
  select public.submit_dashboard_poll_vote(p_poll_id, p_option_index, 0);
$$;

create function public.admin_list_dashboard_polls_for_editing()
returns table (id uuid, question text, options text[], created_at timestamptz, closed_at timestamptz,
  counts integer[], image_path text, option_image_paths text[], revision integer)
language sql
stable
security definer
set search_path = ''
as $$
  select p.*, poll.revision from public.admin_list_dashboard_polls_with_option_images() p
  join public.dashboard_polls poll on poll.id = p.id
  order by (p.closed_at is null) desc, p.created_at desc, p.id desc;
$$;

create function public.get_pending_dashboard_poll_with_revision(p_skipped_poll_ids uuid[])
returns table (id uuid, question text, options text[], image_path text, option_image_paths text[], revision integer)
language sql
stable
security definer
set search_path = ''
as $$
  select p.*, poll.revision from public.get_pending_dashboard_poll_with_option_images(p_skipped_poll_ids) p
  join public.dashboard_polls poll on poll.id = p.id;
$$;

create or replace function public.broadcast_dashboard_poll_change()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op = 'UPDATE' then
    if new.closed_at is not distinct from old.closed_at and new.revision = old.revision then return null; end if;
  end if;
  perform realtime.send('{}'::jsonb, 'polls_changed', 'dashboard-polls', true);
  return null;
end;
$$;

drop trigger dashboard_polls_broadcast_change on public.dashboard_polls;
create trigger dashboard_polls_broadcast_change
  after insert or update of closed_at, revision on public.dashboard_polls
  for each row execute function public.broadcast_dashboard_poll_change();

revoke execute on function public.set_dashboard_poll_draft_images(uuid, uuid, integer, text[], text) from public, anon, authenticated;
revoke execute on function public.admin_create_dashboard_poll_from_template(uuid, text, text[], text[], text),
  public.admin_update_dashboard_poll(uuid, integer, text, text[], text[], text), public.submit_dashboard_poll_vote(uuid, integer, integer),
  public.admin_list_dashboard_polls_for_editing(), public.get_pending_dashboard_poll_with_revision(uuid[]) from public, anon;
grant execute on function public.admin_create_dashboard_poll_from_template(uuid, text, text[], text[], text),
  public.admin_update_dashboard_poll(uuid, integer, text, text[], text[], text), public.submit_dashboard_poll_vote(uuid, integer, integer),
  public.admin_list_dashboard_polls_for_editing(), public.get_pending_dashboard_poll_with_revision(uuid[]) to authenticated;

notify pgrst, 'reload schema';

commit;
