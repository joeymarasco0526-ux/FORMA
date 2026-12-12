-- FORMA messages: one-on-one chats with friends, and group chats.
--
-- The rules in plain words:
-- * Only the people in a chat can see it: its name, who's in it, and its
--   messages. Nobody else can, not even by guessing its id.
-- * Someone added to a group later only sees messages sent after they joined.
-- * You can only send messages as yourself, only in chats you're in, and only
--   while you're still in them. The server sets the time on every message, so
--   it can't be faked.
-- * A one-on-one chat can only be started with an accepted friend, and there is
--   only ever one chat per pair of people (starting it again opens the same one).
--   If you stop being friends, neither of you can send new messages there.
-- * Groups: 2 to 19 friends plus the creator, so 20 people at most. You can
--   only add people who are your accepted friends. The creator is the admin.
--   Only admins can rename the group or add and remove people. Anyone can leave.
--   If the last admin leaves, the longest-standing member becomes admin; when
--   everyone has left, the group is deleted.
-- * Messages are text only, 1 to 2,000 characters. You can edit your own
--   message for 15 minutes (it then shows "Edited"), and delete your own
--   message at any time: its text is wiped from the database for good and it
--   shows "Message deleted". Nobody can edit or delete anyone else's messages.
-- * Blocking: when you block someone, you stop seeing their messages anywhere,
--   your one-on-one chat with them is hidden, neither of you can send in that
--   chat, and they can't add you to groups. They are never told they're blocked:
--   only you can see your block list.
-- * Reports go to the app owner. You can file a report but can't read anyone's
--   reports, including your own.
-- * Anti-spam: at most 30 messages per minute per person.
-- * Live updates use Supabase Realtime, which follows these same rules: you
--   only ever receive changes for chats you're in.

create table if not exists public.conversations (
  id uuid primary key default gen_random_uuid(),
  is_group boolean not null default false,
  name text,
  created_by uuid default auth.uid() references auth.users (id) on delete set null,
  created_at timestamptz not null default now(),
  last_message_at timestamptz not null default now(),
  dm_key text unique,   -- one-on-one chats: the two people's ids, smaller first
  constraint conversations_kind check (
    (is_group and dm_key is null and name is not null and char_length(btrim(name)) between 1 and 60)
    or (not is_group and dm_key is not null and name is null))
);

create table if not exists public.conversation_members (
  conversation_id uuid not null references public.conversations (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  role text not null default 'member' check (role in ('admin', 'member')),
  joined_at timestamptz not null default now(),
  last_read_at timestamptz not null default now(),
  muted boolean not null default false,
  cleared_at timestamptz,   -- "Delete chat" on a one-on-one chat hides what came before
  primary key (conversation_id, user_id)
);
create index if not exists conversation_members_user on public.conversation_members (user_id);

create table if not exists public.messages (
  id uuid primary key default gen_random_uuid(),
  conversation_id uuid not null references public.conversations (id) on delete cascade,
  sender_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  body text not null,
  created_at timestamptz not null default now(),
  edited_at timestamptz,
  deleted boolean not null default false,
  constraint messages_body check (
    (deleted and body = '')
    or (not deleted and char_length(body) between 1 and 2000 and btrim(body) <> ''))
);
create index if not exists messages_conv_time on public.messages (conversation_id, created_at desc);
create index if not exists messages_sender_time on public.messages (sender_id, created_at desc);

create table if not exists public.blocks (
  blocker uuid not null default auth.uid() references auth.users (id) on delete cascade,
  blocked uuid not null references auth.users (id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (blocker, blocked),
  constraint blocks_not_self check (blocker <> blocked)
);
create index if not exists blocks_blocked on public.blocks (blocked);

create table if not exists public.reports (
  id bigint generated always as identity primary key,
  reporter uuid not null default auth.uid() references auth.users (id) on delete cascade,
  reported uuid not null references auth.users (id) on delete cascade,
  conversation_id uuid references public.conversations (id) on delete set null,
  message_id uuid references public.messages (id) on delete set null,
  reason text not null check (reason in ('spam', 'harassment', 'other')),
  created_at timestamptz not null default now()
);

-- ---------- helpers used by the rules ----------
-- When I joined this chat (null if I'm not in it).
create or replace function public.chat_joined_at(c uuid) returns timestamptz
language sql stable security definer set search_path = '' as $$
  select m.joined_at from public.conversation_members m
  where m.conversation_id = c and m.user_id = (select auth.uid());
$$;
create or replace function public.is_chat_member(c uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.conversation_members m
                 where m.conversation_id = c and m.user_id = (select auth.uid()));
$$;
create or replace function public.is_group_admin(c uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.conversation_members m join public.conversations x on x.id = m.conversation_id
                 where m.conversation_id = c and m.user_id = (select auth.uid()) and m.role = 'admin' and x.is_group);
$$;
create or replace function public.is_group_chat(c uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce((select x.is_group from public.conversations x where x.id = c), false);
$$;
-- May I post here? I must be in the chat. In a one-on-one chat we must also
-- still be friends, and neither of us may have blocked the other.
create or replace function public.can_post(c uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.conversation_members m join public.conversations x on x.id = m.conversation_id
    where m.conversation_id = c and m.user_id = (select auth.uid())
      and (x.is_group or exists (
        select 1 from public.conversation_members o
        where o.conversation_id = c and o.user_id <> m.user_id
          and exists (select 1 from public.friendships f where f.status = 'accepted'
                      and least(f.requester, f.addressee) = least(o.user_id, m.user_id)
                      and greatest(f.requester, f.addressee) = greatest(o.user_id, m.user_id))
          and not exists (select 1 from public.blocks b
                          where (b.blocker = m.user_id and b.blocked = o.user_id)
                             or (b.blocker = o.user_id and b.blocked = m.user_id)))));
$$;
-- Internal: accepted friends? / has a blocked b?
create or replace function public.chat_friends(a uuid, b uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.friendships f where f.status = 'accepted'
                 and least(f.requester, f.addressee) = least(a, b) and greatest(f.requester, f.addressee) = greatest(a, b));
$$;
create or replace function public.chat_blocked(a uuid, b uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.blocks x where x.blocker = a and x.blocked = b);
$$;
revoke all on function public.chat_friends(uuid, uuid) from public, anon, authenticated;
revoke all on function public.chat_blocked(uuid, uuid) from public, anon, authenticated;
do $$ declare f text; begin
  foreach f in array array['chat_joined_at(uuid)', 'is_chat_member(uuid)', 'is_group_admin(uuid)', 'is_group_chat(uuid)', 'can_post(uuid)'] loop
    execute format('revoke all on function public.%s from public, anon', f);
    execute format('grant execute on function public.%s to authenticated', f);
  end loop;
end $$;

-- ---------- who can do what ----------
alter table public.conversations enable row level security;
alter table public.conversation_members enable row level security;
alter table public.messages enable row level security;
alter table public.blocks enable row level security;
alter table public.reports enable row level security;
revoke all on table public.conversations, public.conversation_members, public.messages, public.blocks, public.reports from anon, authenticated;
grant select on table public.conversations to authenticated;
grant update (name) on table public.conversations to authenticated;
grant select, delete on table public.conversation_members to authenticated;
grant update (muted) on table public.conversation_members to authenticated;
grant select, insert on table public.messages to authenticated;
grant update (body, deleted) on table public.messages to authenticated;
grant select, insert, delete on table public.blocks to authenticated;
grant insert on table public.reports to authenticated;

drop policy if exists "See chats I'm in" on public.conversations;
drop policy if exists "Admins rename groups" on public.conversations;
create policy "See chats I'm in" on public.conversations
  for select to authenticated using (public.is_chat_member(id));
create policy "Admins rename groups" on public.conversations
  for update to authenticated using (public.is_group_admin(id)) with check (public.is_group_admin(id));

drop policy if exists "See who's in my chats" on public.conversation_members;
drop policy if exists "Mute my own chats" on public.conversation_members;
drop policy if exists "Leave groups, or admins remove people" on public.conversation_members;
create policy "See who's in my chats" on public.conversation_members
  for select to authenticated using (public.is_chat_member(conversation_id));
create policy "Mute my own chats" on public.conversation_members
  for update to authenticated using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
create policy "Leave groups, or admins remove people" on public.conversation_members
  for delete to authenticated using (
    public.is_group_chat(conversation_id)
    and (user_id = (select auth.uid()) or public.is_group_admin(conversation_id)));

drop policy if exists "Read messages in my chats" on public.messages;
drop policy if exists "Send as myself in my chats" on public.messages;
drop policy if exists "Edit or delete my own messages" on public.messages;
create policy "Read messages in my chats" on public.messages
  for select to authenticated using (
    created_at >= public.chat_joined_at(conversation_id)
    and not exists (select 1 from public.blocks b where b.blocker = (select auth.uid()) and b.blocked = messages.sender_id));
create policy "Send as myself in my chats" on public.messages
  for insert to authenticated with check (
    sender_id = (select auth.uid()) and not deleted and edited_at is null and public.can_post(conversation_id));
create policy "Edit or delete my own messages" on public.messages
  for update to authenticated
  using (sender_id = (select auth.uid()) and public.is_chat_member(conversation_id))
  with check (sender_id = (select auth.uid()));

drop policy if exists "See my own blocks" on public.blocks;
drop policy if exists "Block as myself" on public.blocks;
drop policy if exists "Unblock my own blocks" on public.blocks;
create policy "See my own blocks" on public.blocks
  for select to authenticated using (blocker = (select auth.uid()));
create policy "Block as myself" on public.blocks
  for insert to authenticated with check (blocker = (select auth.uid()));
create policy "Unblock my own blocks" on public.blocks
  for delete to authenticated using (blocker = (select auth.uid()));

drop policy if exists "Report as myself" on public.reports;
create policy "Report as myself" on public.reports
  for insert to authenticated with check (
    reporter = (select auth.uid()) and reported <> reporter
    and (conversation_id is null or public.is_chat_member(conversation_id))
    and (message_id is null or exists (select 1 from public.messages m where m.id = message_id)));

-- ---------- message checks the database enforces ----------
create or replace function public.messages_before_insert() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  new.created_at := now();   -- the server's clock, not the phone's
  new.edited_at := null;
  if (select count(*) from public.messages m
      where m.sender_id = new.sender_id and m.created_at > now() - interval '1 minute') >= 30 then
    raise exception 'rate_limit' using errcode = 'P0001', hint = 'At most 30 messages a minute.';
  end if;
  return new;
end $$;
drop trigger if exists messages_before_insert on public.messages;
create trigger messages_before_insert before insert on public.messages
  for each row execute function public.messages_before_insert();

create or replace function public.messages_before_update() returns trigger
language plpgsql set search_path = '' as $$
begin
  if old.deleted then raise exception 'message_deleted' using errcode = 'P0001'; end if;
  new.conversation_id := old.conversation_id; new.sender_id := old.sender_id; new.created_at := old.created_at;
  if new.deleted then
    new.body := ''; new.edited_at := old.edited_at;
  elsif new.body is distinct from old.body then
    if now() - old.created_at > interval '15 minutes' then
      raise exception 'edit_window' using errcode = 'P0001', hint = 'Messages can be edited for 15 minutes.';
    end if;
    new.edited_at := now();
  else
    new.edited_at := old.edited_at;
  end if;
  return new;
end $$;
drop trigger if exists messages_before_update on public.messages;
create trigger messages_before_update before update on public.messages
  for each row execute function public.messages_before_update();

-- A new message moves the chat to the top, and counts as read by its sender.
create or replace function public.messages_after_insert() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  update public.conversations set last_message_at = new.created_at where id = new.conversation_id;
  update public.conversation_members set last_read_at = greatest(last_read_at, new.created_at)
    where conversation_id = new.conversation_id and user_id = new.sender_id;
  return null;
end $$;
drop trigger if exists messages_after_insert on public.messages;
create trigger messages_after_insert after insert on public.messages
  for each row execute function public.messages_after_insert();

-- Someone left or was removed: keep an admin, and delete empty groups.
create or replace function public.members_after_delete() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if not exists (select 1 from public.conversations where id = old.conversation_id) then return null; end if;
  if not exists (select 1 from public.conversation_members where conversation_id = old.conversation_id) then
    delete from public.conversations where id = old.conversation_id;
  elsif not exists (select 1 from public.conversation_members where conversation_id = old.conversation_id and role = 'admin') then
    update public.conversation_members set role = 'admin'
    where (conversation_id, user_id) = (select conversation_id, user_id from public.conversation_members
                                        where conversation_id = old.conversation_id order by joined_at, user_id limit 1);
  end if;
  return null;
end $$;
drop trigger if exists members_after_delete on public.conversation_members;
create trigger members_after_delete after delete on public.conversation_members
  for each row execute function public.members_after_delete();

-- ---------- actions the app calls ----------
-- Open (or start) my one-on-one chat with a friend.
create or replace function public.start_chat(friend uuid) returns uuid
language plpgsql security definer set search_path = '' as $$
declare me uuid := auth.uid(); k text; c uuid;
begin
  if me is null then raise exception 'Not signed in' using errcode = '28000'; end if;
  if friend is null or friend = me or not public.chat_friends(me, friend) then
    raise exception 'not_friends' using errcode = 'P0001'; end if;
  if public.chat_blocked(me, friend) or public.chat_blocked(friend, me) then
    raise exception 'blocked' using errcode = 'P0001'; end if;
  k := least(me, friend)::text || ':' || greatest(me, friend)::text;
  insert into public.conversations (is_group, dm_key, created_by) values (false, k, me)
    on conflict (dm_key) do nothing returning id into c;
  if c is null then select id into c from public.conversations where dm_key = k; end if;
  insert into public.conversation_members (conversation_id, user_id) values (c, me), (c, friend)
    on conflict do nothing;
  return c;
end $$;

-- Make a group with 2 to 19 of my friends.
create or replace function public.create_group(name text, people uuid[]) returns uuid
language plpgsql security definer set search_path = '' as $$
declare me uuid := auth.uid(); n text := btrim(coalesce(name, '')); ids uuid[]; p uuid; c uuid;
begin
  if me is null then raise exception 'Not signed in' using errcode = '28000'; end if;
  if char_length(n) not between 1 and 60 then raise exception 'bad_name' using errcode = 'P0001'; end if;
  select coalesce(array_agg(distinct x), '{}') into ids from unnest(people) x where x is not null and x <> me;
  if cardinality(ids) < 2 then raise exception 'too_few' using errcode = 'P0001'; end if;
  if cardinality(ids) > 19 then raise exception 'group_full' using errcode = 'P0001'; end if;
  foreach p in array ids loop
    if not public.chat_friends(me, p) or public.chat_blocked(p, me) or public.chat_blocked(me, p) then
      raise exception 'not_allowed' using errcode = 'P0001'; end if;
  end loop;
  insert into public.conversations (is_group, name, created_by) values (true, n, me) returning id into c;
  insert into public.conversation_members (conversation_id, user_id, role) values (c, me, 'admin');
  insert into public.conversation_members (conversation_id, user_id) select c, x from unnest(ids) x;
  return c;
end $$;

-- Admins add friends to a group (20 people at most).
create or replace function public.add_to_group(c uuid, people uuid[]) returns integer
language plpgsql security definer set search_path = '' as $$
declare me uuid := auth.uid(); ids uuid[]; p uuid; have int;
begin
  if me is null then raise exception 'Not signed in' using errcode = '28000'; end if;
  if not public.is_group_admin(c) then raise exception 'not_admin' using errcode = 'P0001'; end if;
  perform 1 from public.conversations where id = c for update;   -- one change at a time
  select coalesce(array_agg(distinct x), '{}') into ids from unnest(people) x
    where x is not null and not exists (select 1 from public.conversation_members m where m.conversation_id = c and m.user_id = x);
  foreach p in array ids loop
    if not public.chat_friends(me, p) or public.chat_blocked(p, me) or public.chat_blocked(me, p) then
      raise exception 'not_allowed' using errcode = 'P0001'; end if;
  end loop;
  select count(*) into have from public.conversation_members where conversation_id = c;
  if have + cardinality(ids) > 20 then raise exception 'group_full' using errcode = 'P0001'; end if;
  insert into public.conversation_members (conversation_id, user_id) select c, x from unnest(ids) x;
  return cardinality(ids);
end $$;

-- I've read this chat up to now.
create or replace function public.mark_read(c uuid) returns void
language sql security definer set search_path = '' as $$
  update public.conversation_members set last_read_at = now()
  where conversation_id = c and user_id = (select auth.uid());
$$;

-- "Delete" a one-on-one chat: hide it and its messages for me only. It comes
-- back if a new message arrives. (Groups are left instead.)
create or replace function public.hide_chat(c uuid) returns void
language sql security definer set search_path = '' as $$
  update public.conversation_members m set cleared_at = now(), last_read_at = now()
  where m.conversation_id = c and m.user_id = (select auth.uid())
    and not public.is_group_chat(c);
$$;

-- My chats for the Messages list, newest first: who's in each, the latest
-- message I can see, and whether there's anything unread. Never includes emails.
create or replace function public.my_chats() returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(x.j order by x.t desc), '[]'::jsonb) from (
    select c.last_message_at t, jsonb_build_object(
      'id', c.id, 'group', c.is_group, 'name', c.name, 'at', c.last_message_at,
      'muted', m.muted, 'role', m.role, 'read', m.last_read_at, 'cleared', m.cleared_at,
      'people', (select jsonb_agg(jsonb_build_object('id', p.id, 'username', p.username, 'display_name', p.display_name,
                   'avatar_url', p.avatar_url, 'read', o.last_read_at, 'role', o.role) order by o.joined_at, o.user_id)
                 from public.conversation_members o join public.profiles p on p.id = o.user_id
                 where o.conversation_id = c.id),
      'last', (select jsonb_build_object('id', l.id, 'sender', l.sender_id, 'body', left(l.body, 200), 'deleted', l.deleted, 'at', l.created_at)
               from public.messages l
               where l.conversation_id = c.id and l.created_at >= m.joined_at
                 and (m.cleared_at is null or l.created_at > m.cleared_at)
                 and not public.chat_blocked(m.user_id, l.sender_id)
               order by l.created_at desc limit 1),
      'unread', exists (select 1 from public.messages u
                        where u.conversation_id = c.id and u.sender_id <> m.user_id and not u.deleted
                          and u.created_at > greatest(m.last_read_at, m.joined_at)
                          and not public.chat_blocked(m.user_id, u.sender_id))
    ) j
    from public.conversations c
    join public.conversation_members m on m.conversation_id = c.id and m.user_id = (select auth.uid())
    where c.is_group or not exists (
      select 1 from public.conversation_members o
      where o.conversation_id = c.id and o.user_id <> m.user_id and public.chat_blocked(m.user_id, o.user_id))
  ) x;
$$;

do $$ declare f text; begin
  foreach f in array array['start_chat(uuid)', 'create_group(text, uuid[])', 'add_to_group(uuid, uuid[])',
                           'mark_read(uuid)', 'hide_chat(uuid)', 'my_chats()'] loop
    execute format('revoke all on function public.%s from public, anon', f);
    execute format('grant execute on function public.%s to authenticated', f);
  end loop;
end $$;
revoke all on function public.messages_before_insert() from public, anon, authenticated;
revoke all on function public.messages_after_insert() from public, anon, authenticated;
revoke all on function public.members_after_delete() from public, anon, authenticated;
revoke all on function public.messages_before_update() from public, anon, authenticated;

-- People in a group who aren't my friends can still see each other's photo.
drop policy if exists "FORMA avatars: me and my friends can view" on storage.objects;
drop policy if exists "FORMA avatars: me, my friends and people in my chats can view" on storage.objects;
create policy "FORMA avatars: me, my friends and people in my chats can view" on storage.objects
  for select to authenticated
  using (
    bucket_id = 'avatars' and (
      (storage.foldername(name))[1] = (select auth.uid())::text
      or exists (
        select 1 from public.friendships f
        where f.status = 'accepted'
          and ((f.requester = (select auth.uid()) and f.addressee::text = (storage.foldername(name))[1])
            or (f.addressee = (select auth.uid()) and f.requester::text = (storage.foldername(name))[1]))
      )
      or exists (
        select 1 from public.conversation_members a join public.conversation_members b on b.conversation_id = a.conversation_id
        where a.user_id = (select auth.uid()) and b.user_id::text = (storage.foldername(name))[1]
      )
    )
  );

-- Live updates (Supabase Realtime). Skipped where Realtime isn't set up.
do $$
declare t text;
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    foreach t in array array['messages', 'conversation_members', 'conversations'] loop
      if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = t) then
        execute format('alter publication supabase_realtime add table public.%I', t);
      end if;
    end loop;
  end if;
end $$;
