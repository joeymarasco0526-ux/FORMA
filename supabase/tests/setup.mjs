// Shared stand-in for the parts of Supabase the migrations rely on:
// roles, auth.users, auth.uid(), default grants, and a minimal storage schema
// (buckets, objects with Row Level Security, storage.foldername).
import fs from 'fs';
import path from 'path';
export const STUB = `
create role anon nologin; create role authenticated nologin;
create schema auth; grant usage on schema auth, public to anon, authenticated;
create table auth.users (id uuid primary key, email text unique, raw_user_meta_data jsonb);
create function auth.uid() returns uuid language sql stable as $$
  select nullif(coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub', ''), '')::uuid $$;
grant execute on function auth.uid() to anon, authenticated;
alter default privileges in schema public grant all on tables to anon, authenticated;
alter default privileges in schema public grant all on functions to anon, authenticated;
create schema storage; grant usage on schema storage to anon, authenticated;
create table storage.buckets (id text primary key, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);
create table storage.objects (id uuid primary key default gen_random_uuid(), bucket_id text references storage.buckets(id),
  name text, owner uuid default auth.uid(), data bytea, updated_at timestamptz default now(), unique (bucket_id, name));
alter table storage.objects enable row level security;
grant select, insert, update, delete on storage.objects to authenticated;
create function storage.foldername(name text) returns text[] language sql immutable as $$
  select (string_to_array(name, '/'))[1:array_length(string_to_array(name, '/'), 1) - 1] $$;
grant execute on function storage.foldername(text) to anon, authenticated;
`;
// All migrations in order.
export function migrations() {
  const dir = process.env.FORMA_MIGRATIONS || path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'migrations');
  return fs.readdirSync(dir).filter(f => f.endsWith('.sql') && !/push/.test(f)).sort().map(f => fs.readFileSync(path.join(dir, f), 'utf8'));
}
