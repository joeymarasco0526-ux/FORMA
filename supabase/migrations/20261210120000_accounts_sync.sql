-- FORMA accounts and sync.
--
-- profiles: one row per account with its unique username.
-- workouts, splits, settings: one row per item, owned by an account.
--   data        the item itself (the same JSON the phone keeps)
--   deleted     true once the item is deleted (kept so other phones learn about it)
--   updated_at  when the change was made on the phone; the newest change wins
--   synced_at   server time of the last write; phones ask "what changed since…"
--
-- Row Level Security is on for every table. Signed-in people can only read and
-- write rows whose user_id is their own account; logged-out visitors get nothing.

-- ---------- profiles ----------
create table if not exists public.profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  username text not null unique check (username ~ '^[a-z0-9_]{3,20}$'),
  created_at timestamptz not null default now()
);
alter table public.profiles enable row level security;
revoke all on table public.profiles from anon, authenticated;
grant select on table public.profiles to authenticated;
drop policy if exists "Read my own profile" on public.profiles;
create policy "Read my own profile" on public.profiles
  for select to authenticated using ((select auth.uid()) = id);

-- The profile is made by the database at sign-up, from the username the app
-- sends. A missing, invalid or taken username makes the sign-up fail.
create or replace function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into public.profiles (id, username)
  values (new.id, lower(new.raw_user_meta_data ->> 'username'));
  return new;
end $$;
drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created after insert on auth.users
  for each row execute function public.handle_new_user();

-- Lets the sign-up screen say "That username is taken" before sending the form.
-- It only answers yes or no; it never returns anyone's details.
create or replace function public.username_available(name text) returns boolean
language sql stable security definer set search_path = '' as $$
  select not exists (select 1 from public.profiles where username = lower(name));
$$;
revoke all on function public.username_available(text) from public;
grant execute on function public.username_available(text) to anon, authenticated;

-- ---------- synced items ----------
-- Newest change wins: an older edit arriving late is ignored instead of
-- overwriting a newer one. Every accepted write gets a fresh synced_at.
create or replace function public.sync_guard() returns trigger
language plpgsql set search_path = '' as $$
begin
  if tg_op = 'UPDATE' and new.updated_at < old.updated_at then
    return null;
  end if;
  new.synced_at := clock_timestamp();
  return new;
end $$;

do $$
declare t text;
begin
  foreach t in array array['workouts', 'splits', 'settings'] loop
    execute format($f$
      create table if not exists public.%1$I (
        user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
        id text not null,
        data jsonb,
        deleted boolean not null default false,
        updated_at timestamptz not null,
        synced_at timestamptz not null default now(),
        primary key (user_id, id)
      );
      create index if not exists %1$s_user_synced on public.%1$I (user_id, synced_at);
      alter table public.%1$I enable row level security;
      revoke all on table public.%1$I from anon, authenticated;
      grant select, insert, update on table public.%1$I to authenticated;
      drop policy if exists "Read my own rows" on public.%1$I;
      drop policy if exists "Add my own rows" on public.%1$I;
      drop policy if exists "Change my own rows" on public.%1$I;
      create policy "Read my own rows" on public.%1$I
        for select to authenticated using ((select auth.uid()) = user_id);
      create policy "Add my own rows" on public.%1$I
        for insert to authenticated with check ((select auth.uid()) = user_id);
      create policy "Change my own rows" on public.%1$I
        for update to authenticated using ((select auth.uid()) = user_id)
        with check ((select auth.uid()) = user_id);
      drop trigger if exists %1$s_sync_guard on public.%1$I;
      create trigger %1$s_sync_guard before insert or update on public.%1$I
        for each row execute function public.sync_guard();
    $f$, t);
  end loop;
end $$;
