-- FORMA account deletion.
--
-- In plain words:
-- * Only the delete-account Edge Function can run this (it uses the service
--   role on the server; the app never has that key). The function first checks
--   who you are and your password.
-- * It erases everything that is yours: workouts, splits, settings, profile,
--   friendships, blocks (yours and other people's of you), reports you made or
--   that were about you, and your chat memberships.
-- * Messages you sent in chats that still have other people in them are wiped
--   (no text left) and show as "Message deleted" from "Deleted user". Once your
--   login is removed, the database forgets who sent them.
-- * One-on-one chats are keyed by both people's ids; that key is replaced so
--   your id doesn't linger. Groups you led get a new admin; empty chats go away.
-- * Your photo is removed from Storage, and your login itself is deleted, by
--   the Edge Function.

-- Messages outlive a deleted sender as "Deleted user".
alter table public.messages alter column sender_id drop not null;
alter table public.messages drop constraint if exists messages_sender_id_fkey;
alter table public.messages add constraint messages_sender_id_fkey
  foreign key (sender_id) references auth.users (id) on delete set null;

-- The edit/delete guard must let the database forget the sender.
create or replace function public.messages_before_update() returns trigger
language plpgsql set search_path = '' as $$
begin
  if new.sender_id is null and old.sender_id is not null then
    -- the sender's account was deleted: keep the wiped message, drop who sent it
    new.conversation_id := old.conversation_id; new.created_at := old.created_at;
    new.body := ''; new.deleted := true; new.edited_at := old.edited_at;
    return new;
  end if;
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

create or replace function public.delete_account_data(uid uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if uid is null then raise exception 'no user'; end if;
  -- my messages: wipe the text everywhere
  update public.messages set deleted = true, body = '' where sender_id = uid and not deleted;
  -- one-on-one chat keys contain my id
  update public.conversations set dm_key = 'closed:' || id::text
    where not is_group and dm_key like '%' || uid::text || '%';
  update public.conversations set created_by = null where created_by = uid;
  -- leave every chat (groups keep an admin; empty chats are removed)
  delete from public.conversation_members where user_id = uid;
  delete from public.reports where reporter = uid or reported = uid;
  delete from public.blocks where blocker = uid or blocked = uid;
  delete from public.friendships where requester = uid or addressee = uid;
  delete from public.workouts where user_id = uid;
  delete from public.splits where user_id = uid;
  delete from public.settings where user_id = uid;
  delete from public.profiles where id = uid;
end $$;
revoke all on function public.delete_account_data(uuid) from public, anon, authenticated;
do $$ begin
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant execute on function public.delete_account_data(uuid) to service_role;
  end if;
end $$;
