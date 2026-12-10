-- FORMA: friends can see the splits you choose to share.
--
-- The rules in plain words:
--   * Each split has a "Share with friends" switch. It starts off, so nothing
--     is shared until you turn it on.
--   * You can always read and change your own splits (unchanged).
--   * A friend you have ACCEPTED can read a split of yours only while its
--     switch is on. They can never change or delete it: the only change rules
--     are still "my own rows only".
--   * Pending requests, people who aren't your friend and logged-out visitors
--     see none of your splits.
--   * Turning the switch off, deleting the split or removing the friend hides
--     it from them straight away, because the check runs on every read.
--   * Workouts, notes, PRs and settings are not shared at all: their rules
--     still say "my own rows only".
--   * Copying a friend's split makes a brand-new split in your own account;
--     it isn't linked to theirs, so editing yours never changes theirs.

alter table public.splits add column if not exists shared boolean not null default false;

-- The switch lives inside the split the phone sends (data.shared). The database
-- copies it into the column, so the column always matches; a deleted split is
-- never shared.
create or replace function public.splits_set_shared() returns trigger
language plpgsql set search_path = '' as $$
begin
  new.shared := coalesce(not new.deleted
    and jsonb_typeof(new.data -> 'shared') = 'boolean'
    and (new.data ->> 'shared')::boolean, false);
  return new;
end $$;
drop trigger if exists splits_set_shared on public.splits;
create trigger splits_set_shared before insert or update on public.splits
  for each row execute function public.splits_set_shared();

create index if not exists splits_shared_user on public.splits (user_id) where shared;

drop policy if exists "Friends read my shared splits" on public.splits;
create policy "Friends read my shared splits" on public.splits
  for select to authenticated using (
    shared and exists (
      select 1 from public.friendships f
      where f.status = 'accepted'
        and ((f.requester = (select auth.uid()) and f.addressee = splits.user_id)
          or (f.addressee = (select auth.uid()) and f.requester = splits.user_id))
    )
  );
