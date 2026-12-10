-- FORMA reminders: one row per phone that turned reminders on.
-- Row Level Security is on with no policies, so only the Edge Function
-- (using the service role) can read or write this table.
create table if not exists public.push_devices (
  id text primary key,
  secret_hash text not null,
  subscription jsonb not null,
  tz text not null default 'UTC',
  settings jsonb not null default '{}'::jsonb,
  state jsonb not null default '{}'::jsonb,
  last_sent jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table public.push_devices enable row level security;
