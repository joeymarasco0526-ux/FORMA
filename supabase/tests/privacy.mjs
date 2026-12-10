// Proves nobody can see another person's email: Alice and Bob are friends
// (with a shared split and a photo), Carol is a stranger. Every table, view and
// function a signed-in person can reach is read as Bob and Carol, and the
// results are searched for Alice's email.
// Run: node privacy.mjs   (needs @electric-sql/pglite installed nearby or in NODE_PATH)
import { PGlite } from '@electric-sql/pglite';
import { STUB, migrations } from './setup.mjs';
const db = new PGlite();
const q = async (s, p) => (await db.query(s, p)).rows;
await db.exec(STUB);
for (const m of migrations()) await db.exec(m);
const A = 'aaaaaaaa-0000-0000-0000-000000000001', B = 'bbbbbbbb-0000-0000-0000-000000000002', C = 'cccccccc-0000-0000-0000-000000000003';
const MAIL = { [A]: 'alice.secret@example.com', [B]: 'bob.secret@example.com', [C]: 'carol.secret@example.com' };
for (const [id, u] of [[A, 'alice'], [B, 'bob'], [C, 'carol']]) await q(`insert into auth.users values ($1,$2,$3)`, [id, MAIL[id], JSON.stringify({ username: u })]);
let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log((c ? 'PASS ' : 'FAIL ') + m); };
const as = async (uid, fn) => {
  await db.exec('begin'); await db.exec(uid ? 'set local role authenticated' : 'set local role anon');
  if (uid) await db.query(`select set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: uid })]);
  try { const r = await fn(); await db.exec('commit'); return r; } catch (e) { await db.exec('rollback'); return { err: e.message }; }
};
// Alice: friends with Bob, a shared split, a photo, a workout with a note.
await as(A, () => q(`select public.send_friend_request('bob')`));
await as(B, () => q(`update public.friendships set status='accepted' where addressee=$1`, [B]));
await as(A, () => q(`insert into public.splits (user_id,id,data,updated_at) values ($1,'s1','{"name":"PPL","shared":true,"days":[]}',now())`, [A]));
await as(A, () => q(`insert into public.workouts (user_id,id,data,updated_at) values ($1,'w1','{"date":"2026-12-10","ex":[]}',now())`, [A]));
await as(A, () => q(`insert into storage.objects (bucket_id,name,owner,data) values ('avatars',$1,$2,'\\x00')`, [A + '/avatar.jpg', A]));
await as(A, () => q(`update public.profiles set display_name='Alice', avatar_url=$1 where id=$2`, [A + '/avatar.jpg', A]));

// 1. No table the app can read has an email column.
const cols = await q(`select table_schema||'.'||table_name||'.'||column_name c from information_schema.columns
  where table_schema in ('public','storage') and column_name ilike '%mail%'`);
ok(cols.length === 0, 'no public or storage table has an email column' + (cols.length ? ': ' + cols.map(r => r.c).join(', ') : ''));

// 2. Everything Bob and Carol can read contains no one else's email.
const rels = (await q(`select n.nspname s, c.relname t from pg_class c join pg_namespace n on n.oid=c.relnamespace
  where n.nspname in ('public','storage','auth') and c.relkind in ('r','v','m')`)).map(r => `${r.s}.${r.t}`);
for (const [who, uid] of [['Bob (friend)', B], ['Carol (stranger)', C]]) {
  let leaked = [], readable = [];
  for (const rel of rels) {
    const r = await as(uid, () => q(`select * from ${rel}`));
    if (r.err) continue;
    readable.push(rel);
    const txt = JSON.stringify(r);
    for (const [id, m] of Object.entries(MAIL)) if (id !== uid && txt.includes(m)) leaked.push(rel);
  }
  ok(leaked.length === 0, `${who} can read ${readable.length} tables and none shows another person's email` + (leaked.length ? ' — LEAK in ' + leaked.join(', ') : ''));
}

// 3. Look-ups and friend requests never return an email.
for (const [who, uid] of [['Bob', B], ['Carol', C]]) {
  const r = JSON.stringify(await as(uid, () => q(`select * from public.find_profile('alice')`)));
  ok(r.includes('alice') && !r.includes(MAIL[A]), `${who}'s username look-up of Alice returns no email`);
}
let r = await as(C, () => q(`select * from public.find_profile($1)`, [MAIL[A]]));
ok(Array.isArray(r) && r.length === 0, 'searching by an email finds nobody (no way to test if an email has an account)');
r = await as(C, () => q(`select public.send_friend_request($1) s`, [MAIL[A]]));
ok(Array.isArray(r) && r[0].s === 'not_found', 'a friend request by email is treated as not found');
r = await as(C, () => q(`select public.username_available($1) s`, [MAIL[A]]));
ok(Array.isArray(r) && r[0].s === true, "the username check can't be used to test emails either");

// 4. Every function a signed-in person may call, called as Carol: no emails come back.
const fns = await q(`select p.oid::regprocedure::text f, pg_get_function_identity_arguments(p.oid) a from pg_proc p join pg_namespace n on n.oid=p.pronamespace
  where n.nspname='public' and has_function_privilege('authenticated', p.oid, 'execute') and p.prorettype <> 'trigger'::regtype`);
let fnLeak = [];
for (const { f, a } of fns) {
  const args = a ? a.split(',').map(() => `'alice'`).join(',') : '';
  const name = f.replace(/\(.*$/, '');
  const out = await as(C, () => q(`select to_jsonb(x) j from ${name}(${args}) x`).catch(() => q(`select ${name}(${args}) j`)));
  if (!out.err && Object.values(MAIL).some(m => m !== MAIL[C] && JSON.stringify(out).includes(m))) fnLeak.push(name);
}
ok(fnLeak.length === 0, `none of the ${fns.length} functions a signed-in person can call returns an email` + (fnLeak.length ? ': ' + fnLeak.join(', ') : ''));

// 5. Logged-out visitors get nothing at all.
let open = [];
for (const rel of rels) { const x = await as(null, () => q(`select * from ${rel} limit 1`)); if (!x.err && x.length) open.push(rel); }
ok(open.length === 0, 'logged-out visitors can read no rows anywhere' + (open.length ? ': ' + open.join(', ') : ''));
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
