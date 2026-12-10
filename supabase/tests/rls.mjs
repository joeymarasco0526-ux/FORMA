import { PGlite } from '@electric-sql/pglite';
import fs from 'fs';
const db = new PGlite();
const q = async (s, p) => (await db.query(s, p)).rows;
const ex = s => db.exec(s);
// Minimal stand-in for Supabase: roles, auth schema, auth.uid(), and its default grants.
await ex(`
create role anon nologin; create role authenticated nologin;
create schema auth; grant usage on schema auth, public to anon, authenticated;
create table auth.users (id uuid primary key, email text, raw_user_meta_data jsonb);
create function auth.uid() returns uuid language sql stable as $$
  select nullif(coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub', ''), '')::uuid $$;
grant execute on function auth.uid() to anon, authenticated;
alter default privileges in schema public grant all on tables to anon, authenticated;
alter default privileges in schema public grant all on functions to anon, authenticated;
`);
await ex(fs.readFileSync(process.argv[2], 'utf8'));
await ex(fs.readFileSync(process.argv[2], 'utf8')); // safe to run twice
const A = '11111111-1111-1111-1111-111111111111', B = '22222222-2222-2222-2222-222222222222';
let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log((c ? 'PASS ' : 'FAIL ') + m); };
const as = async (uid, fn) => {
  await ex('begin'); await ex(uid ? 'set local role authenticated' : 'set local role anon');
  if (uid) await db.query(`select set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: uid, role: 'authenticated' })]);
  try { const r = await fn(); await ex('commit'); return r; } catch (e) { await ex('rollback'); return { err: e.message }; }
};
// sign-ups
await q(`insert into auth.users values ($1,'a@test.dev','{"username":"Lifter_A"}')`, [A]);
await q(`insert into auth.users values ($1,'b@test.dev','{"username":"lifter_b"}')`, [B]);
ok((await q('select username from public.profiles order by username')).map(r => r.username).join() === 'lifter_a,lifter_b', 'usernames saved in lowercase at sign-up');
let e = null; try { await q(`insert into auth.users values (gen_random_uuid(),'c@test.dev','{"username":"LIFTER_A"}')`); } catch (x) { e = x.message; }
ok(e && /duplicate|unique/.test(e), 'a taken username blocks the sign-up');
e = null; try { await q(`insert into auth.users values (gen_random_uuid(),'d@test.dev','{"username":"no"}')`); } catch (x) { e = x.message; }
ok(e && /check/.test(e), 'a too-short username blocks the sign-up');
e = null; try { await q(`insert into auth.users values (gen_random_uuid(),'d@test.dev','{}')`); } catch (x) { e = x.message; }
ok(e && /null/.test(e), 'a missing username blocks the sign-up');
ok((await as(null, () => q(`select public.username_available('lifter_a') a, public.username_available('NEW_one') b`)))[0].a === false, 'logged-out check: lifter_a is taken');
ok((await as(null, () => q(`select public.username_available('new_one') b`)))[0].b === true, 'logged-out check: new_one is free');
// A writes
const t1 = '2026-12-10T10:00:00Z', t2 = '2026-12-10T11:00:00Z';
let r = await as(A, () => q(`insert into public.workouts (user_id,id,data,updated_at) values ($1,'w1','{"date":"2026-12-10","ex":[]}',$2) on conflict (user_id,id) do update set data=excluded.data, deleted=excluded.deleted, updated_at=excluded.updated_at`, [A, t2]));
ok(!r.err, 'A can save a workout' + (r.err ? ' ' + r.err : ''));
await as(A, () => q(`insert into public.splits (user_id,id,data,updated_at) values ($1,'s1','{"days":[]}',$2)`, [A, t1]));
await as(A, () => q(`insert into public.settings (user_id,id,data,updated_at) values ($1,'main','{"units":"kg"}',$2)`, [A, t1]));
ok((await as(A, () => q('select id from public.workouts'))).length === 1, 'A sees their own workout');
// B cannot see or touch A's rows
for (const t of ['workouts', 'splits', 'settings', 'profiles']) {
  const rows = await as(B, () => q(`select * from public.${t}`));
  ok(Array.isArray(rows) && rows.every(x => (x.user_id || x.id) !== A) && !rows.some(x => x.user_id === A), `B sees none of A's ${t}`);
}
r = await as(B, () => q(`insert into public.workouts (user_id,id,data,updated_at) values ($1,'evil','{}',now())`, [A]));
ok(!!r.err, "B can't add a row to A's account");
r = await as(B, () => q(`update public.workouts set data='{"hacked":1}' where user_id=$1 returning *`, [A]));
ok(Array.isArray(r) && r.length === 0, "B can't change A's rows");
r = await as(B, () => q(`delete from public.workouts where user_id=$1 returning *`, [A]));
ok(!!r.err || r.length === 0, "B can't delete A's rows");
r = await as(B, () => q(`update public.workouts set user_id=$2 where user_id=$1 returning *`, [B, A]));
ok(Array.isArray(r) ? r.length === 0 : true, "B can't move rows into A's account");
// logged-out visitors get nothing
for (const t of ['workouts', 'splits', 'settings', 'profiles']) {
  const rr = await as(null, () => q(`select * from public.${t}`));
  ok(!!rr.err, `logged-out visitors can't read ${t}`);
}
// newest change wins
const up = (uid, ts, data) => as(uid, () => q(`insert into public.workouts (user_id,id,data,updated_at) values ($1,'w1',$3,$2) on conflict (user_id,id) do update set data=excluded.data, deleted=excluded.deleted, updated_at=excluded.updated_at`, [uid, ts, data]));
const before = (await q(`select synced_at from public.workouts where id='w1'`))[0].synced_at;
await up(A, t1, '{"old":true}');
ok((await q(`select data from public.workouts where id='w1'`))[0].data.old === undefined, 'an older edit arriving late is ignored');
await up(A, '2026-12-10T12:00:00Z', '{"date":"2026-12-10","ex":[],"new":true}');
const after = (await q(`select data, synced_at from public.workouts where id='w1'`))[0];
ok(after.data.new === true, 'a newer edit replaces the old one');
ok(after.synced_at > before, 'synced_at moves forward on each accepted change');
// profile can't be edited by the owner directly (only via sign-up)
r = await as(A, () => q(`update public.profiles set username='zzz' where id=$1 returning *`, [A]));
ok(!!r.err, "A can't rename their username by hand (for now)");
const pol = await q(`select tablename, policyname, cmd from pg_policies where schemaname='public' order by 1,2`);
console.log(pol.map(p => `${p.tablename}: ${p.policyname} (${p.cmd})`).join('\n'));
const rls = await q(`select relname, relrowsecurity from pg_class where relnamespace='public'::regnamespace and relkind='r'`);
ok(rls.every(x => x.relrowsecurity), 'Row Level Security is on for every table: ' + rls.map(x => x.relname).join(', '));
console.log(`\n${pass} passed, ${fail} failed`);
