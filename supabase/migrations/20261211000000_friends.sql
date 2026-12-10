-- FORMA friends: profile names, photos and invite codes, friend requests,
-- and private profile photos.
--
-- Plain-words summary of the rules:
-- * You can always see and edit your own profile (name and photo only; your
--   username and invite code can't be changed by hand).
-- * You can see the profile of someone only once you're connected to them by a
--   friend request (either direction, pending or accepted). There is no way to
--   list or browse everyone.
-- * To find someone you must type their exact username or invite code. The
--   lookup answers with that one person's username and name, nothing else.
-- * You only ever see friend requests and friendships you're part of.
-- * You can send requests only as yourself. Only the person who received a
--   request can accept it. The receiver can decline it, the sender can cancel
--   it, and either friend can remove an accepted friendship.
-- * One friendship per pair of people, and nobody can friend themselves.
-- * Photos: you can add, replace or delete only your own photo. You and your
--   accepted friends can view it; nobody else can.

-- ---------- profiles: name, photo, invite code ----------
alter table public.profiles add column if not exists display_name text;
alter table public.profiles add column if not exists avatar_url text;
alter table public.profiles add column if not exists invite_code text;

-- Six letters/numbers, leaving out look-alikes (0/O, 1/I).
create or replace function public.new_invite_code() returns text
language plpgsql volatile set search_path = '' as $$
declare
  abc constant text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  c text;
begin
  loop
    c := '';
    for i in 1..6 loop
      c := c || substr(abc, 1 + floor(random() * length(abc))::int, 1);
    end loop;
    exit when not exists (select 1 from public.profiles where invite_code = c);
  end loop;
  return c;
end $$;
revoke all on function public.new_invite_code() from public, anon, authenticated;

update public.profiles set invite_code = public.new_invite_code() where invite_code is null;
alter table public.profiles alter column invite_code set default public.new_invite_code();
alter table public.profiles alter column invite_code set not null;
create unique index if not exists profiles_invite_code on public.profiles (invite_code);

do $$ begin
  alter table public.profiles add constraint profiles_invite_code_format check (invite_code ~ '^[A-Z2-9]{6}$');
exception when duplicate_object then null; end $$;
do $$ begin
  alter table public.profiles add constraint profiles_display_name_len
    check (display_name is null or char_length(btrim(display_name)) between 1 and 40);
exception when duplicate_object then null; end $$;
-- A photo address can only point into the owner's own folder.
do $$ begin
  alter table public.profiles add constraint profiles_avatar_own_folder
    check (avatar_url is null or avatar_url ~ ('^' || id::text || '/avatar\.jpg(\?v=[0-9]+)?$'));
exception when duplicate_object then null; end $$;

-- ---------- friendships ----------
create table if not exists public.friendships (
  id bigint generated always as identity primary key,
  requester uuid not null default auth.uid() references auth.users (id) on delete cascade,
  addressee uuid not null references auth.users (id) on delete cascade,
  status text not null default 'pending' check (status in ('pending', 'accepted')),
  created_at timestamptz not null default now(),
  constraint friendships_not_self check (requester <> addressee)
);
-- One row per pair, whichever way round it was sent.
create unique index if not exists friendships_pair
  on public.friendships (least(requester, addressee), greatest(requester, addressee));
create index if not exists friendships_addressee on public.friendships (addressee);
alter table public.friendships enable row level security;
revoke all on table public.friendships from anon, authenticated;
grant select, insert, delete on table public.friendships to authenticated;
grant update (status) on table public.friendships to authenticated;

drop policy if exists "See friendships I'm part of" on public.friendships;
drop policy if exists "Send requests as myself" on public.friendships;
drop policy if exists "Only the receiver accepts" on public.friendships;
drop policy if exists "Either person can remove" on public.friendships;
create policy "See friendships I'm part of" on public.friendships
  for select to authenticated
  using ((select auth.uid()) in (requester, addressee));
create policy "Send requests as myself" on public.friendships
  for insert to authenticated
  with check (requester = (select auth.uid()) and status = 'pending');
create policy "Only the receiver accepts" on public.friendships
  for update to authenticated
  using (addressee = (select auth.uid()) and status = 'pending')
  with check (addressee = (select auth.uid()) and status = 'accepted');
-- Receiver deleting a pending request = decline; sender deleting it = cancel;
-- either deleting an accepted one = remove friend.
create policy "Either person can remove" on public.friendships
  for delete to authenticated
  using ((select auth.uid()) in (requester, addressee));

-- ---------- who can see which profiles ----------
revoke all on table public.profiles from anon, authenticated;
grant select on table public.profiles to authenticated;
grant update (display_name, avatar_url) on table public.profiles to authenticated;
drop policy if exists "Read my own profile" on public.profiles;
drop policy if exists "Read my profile and people I'm connected to" on public.profiles;
drop policy if exists "Edit my own profile" on public.profiles;
create policy "Read my profile and people I'm connected to" on public.profiles
  for select to authenticated
  using (
    id = (select auth.uid())
    or exists (
      select 1 from public.friendships f
      where (f.requester = (select auth.uid()) and f.addressee = profiles.id)
         or (f.addressee = (select auth.uid()) and f.requester = profiles.id)
    )
  );
create policy "Edit my own profile" on public.profiles
  for update to authenticated
  using (id = (select auth.uid()))
  with check (id = (select auth.uid()));

-- Exact lookup by username (with or without @) or invite code. Returns at most
-- one person's username and name; never a list.
create or replace function public.find_profile(q text)
returns table (username text, display_name text)
language sql stable security definer set search_path = '' as $$
  select p.username, p.display_name from public.profiles p
  where (select auth.uid()) is not null
    and (p.username = lower(ltrim(btrim(q), '@'))
         or p.invite_code = upper(regexp_replace(q, '\s', '', 'g')))
  limit 1;
$$;
revoke all on function public.find_profile(text) from public, anon;
grant execute on function public.find_profile(text) to authenticated;

-- Send a request by username or invite code. Answers with one word:
-- sent, accepted (they had already asked you, so you're now friends),
-- already_sent, friends, self, not_found.
create or replace function public.send_friend_request(q text) returns text
language plpgsql security definer set search_path = '' as $$
declare
  me uuid := auth.uid();
  them uuid;
  f public.friendships;
begin
  if me is null then raise exception 'Not signed in' using errcode = '28000'; end if;
  select p.id into them from public.profiles p
  where p.username = lower(ltrim(btrim(q), '@'))
     or p.invite_code = upper(regexp_replace(q, '\s', '', 'g'))
  limit 1;
  if them is null then return 'not_found'; end if;
  if them = me then return 'self'; end if;
  select * into f from public.friendships x
  where (x.requester = me and x.addressee = them) or (x.requester = them and x.addressee = me);
  if found then
    if f.status = 'accepted' then return 'friends'; end if;
    if f.requester = me then return 'already_sent'; end if;
    update public.friendships set status = 'accepted' where id = f.id;
    return 'accepted';
  end if;
  insert into public.friendships (requester, addressee) values (me, them);
  return 'sent';
exception when unique_violation then
  return 'already_sent';
end $$;
revoke all on function public.send_friend_request(text) from public, anon;
grant execute on function public.send_friend_request(text) to authenticated;

-- ---------- profile photos (private bucket) ----------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('avatars', 'avatars', false, 1048576, array['image/jpeg'])
on conflict (id) do update set public = false, file_size_limit = excluded.file_size_limit,
  allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists "FORMA avatars: add my own" on storage.objects;
drop policy if exists "FORMA avatars: replace my own" on storage.objects;
drop policy if exists "FORMA avatars: delete my own" on storage.objects;
drop policy if exists "FORMA avatars: me and my friends can view" on storage.objects;
create policy "FORMA avatars: add my own" on storage.objects
  for insert to authenticated
  with check (bucket_id = 'avatars' and (storage.foldername(name))[1] = (select auth.uid())::text);
create policy "FORMA avatars: replace my own" on storage.objects
  for update to authenticated
  using (bucket_id = 'avatars' and (storage.foldername(name))[1] = (select auth.uid())::text)
  with check (bucket_id = 'avatars' and (storage.foldername(name))[1] = (select auth.uid())::text);
create policy "FORMA avatars: delete my own" on storage.objects
  for delete to authenticated
  using (bucket_id = 'avatars' and (storage.foldername(name))[1] = (select auth.uid())::text);
create policy "FORMA avatars: me and my friends can view" on storage.objects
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
    )
  );
