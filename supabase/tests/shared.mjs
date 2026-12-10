// Checks the shared-splits rules: Alice and Bob are friends, Carol isn't.
// Run: node shared.mjs   (needs @electric-sql/pglite installed nearby or in NODE_PATH)
import { PGlite } from '@electric-sql/pglite';
import { STUB, migrations } from './setup.mjs';
const db = new PGlite();
const q = async (s, p) => (await db.query(s, p)).rows;
await db.exec(STUB);
for (const m of migrations()) { await db.exec(m); await db.exec(m); } // safe to run twice
const A = 'aaaaaaaa-0000-0000-0000-000000000001', B = 'bbbbbbbb-0000-0000-0000-000000000002', C = 'cccccccc-0000-0000-0000-000000000003';
for (const [id, u] of [[A, 'alice'], [B, 'bob'], [C, 'carol']]) await q(`insert into auth.users values ($1,$2,$3)`, [id, u + '@t.dev', JSON.stringify({ username: u })]);
let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log((c ? 'PASS ' : 'FAIL ') + m); };
const as = async (uid, fn) => {
  await db.exec('begin'); await db.exec(uid ? 'set local role authenticated' : 'set local role anon');
  if (uid) await db.query(`select set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: uid })]);
  try { const r = await fn(); await db.exec('commit'); return r; } catch (e) { await db.exec('rollback'); return { err: e.message }; }
};
let t = Date.parse('2026-12-12T10:00:00Z');
const put = (u, id, data, deleted = false) => as(u, () => q(`insert into public.splits (user_id,id,data,deleted,updated_at) values ($1,$2,$3,$4,$5)
  on conflict (user_id,id) do update set data=excluded.data, deleted=excluded.deleted, updated_at=excluded.updated_at`, [u, id, data, deleted, new Date(t += 1000).toISOString()]));
const sees = async (u, owner) => { const r = await as(u, () => q(`select id from public.splits where user_id=$1 order by id`, [owner])); return r.err ? [] : r.map(x => x.id); };
const split = (name, shared) => ({ name, shared, days: [{ name: 'Push', ex: [{ name: 'Bench', sets: '3', reps: '8-12' }] }] });

await put(A, 'ppl', split('PPL', true));
await put(A, 'arms', split('Arms', false));
await put(A, 'legacy', { name: 'Old', days: [] }); // made before the switch existed
await put(A, 'gone', split('Gone', true), true);  // deleted while shared
ok(JSON.stringify((await q(`select id, shared from public.splits order by id`)).map(r => [r.id, r.shared])) === '[["arms",false],["gone",false],["legacy",false],["ppl",true]]',
  'the shared column follows the switch; old and deleted splits are not shared');
ok((await sees(A, A)).length === 4, 'Alice still reads all her own splits');
ok((await sees(B, A)).length === 0 && (await sees(C, A)).length === 0, 'before any friendship nobody else sees them');
// Pending request
await as(A, () => q(`select public.send_friend_request('bob')`));
ok((await sees(B, A)).length === 0, 'a pending request shows nothing');
await as(B, () => q(`update public.friendships set status='accepted' where addressee=$1`, [B]));
ok(JSON.stringify(await sees(B, A)) === '["ppl"]', 'accepted friend Bob sees only the shared split');
ok((await sees(C, A)).length === 0, 'Carol (not a friend) sees nothing');
ok((await sees(null, A)).length === 0, 'logged-out visitors see nothing');
let r = await as(B, () => q(`select * from public.workouts where user_id=$1`, [A]));
ok(Array.isArray(r) && r.length === 0, "Bob can't read Alice's workouts");
await as(A, () => q(`insert into public.settings (user_id,id,data,updated_at) values ($1,'main','{"units":"kg"}',now())`, [A]));
await as(A, () => q(`insert into public.workouts (user_id,id,data,updated_at) values ($1,'w1','{"date":"2026-12-12","ex":[]}',now())`, [A]));
r = await as(B, () => q(`select * from public.settings where user_id=$1`, [A]));
ok(Array.isArray(r) && r.length === 0, "Bob can't read Alice's settings");
// Bob can't change or delete it
r = await as(B, () => q(`update public.splits set data='{"name":"hacked","days":[]}' where user_id=$1 returning id`, [A]));
ok(Array.isArray(r) && r.length === 0, "Bob can't edit Alice's shared split");
r = await as(B, () => q(`delete from public.splits where user_id=$1 returning id`, [A]));
ok(!!r.err || r.length === 0, "Bob can't delete Alice's split");
r = await as(B, () => q(`insert into public.splits (user_id,id,data,updated_at) values ($1,'ppl','{"name":"x","days":[]}',now()+interval '1 day')
  on conflict (user_id,id) do update set data=excluded.data returning id`, [A]));
ok(!!r.err, "Bob can't overwrite it by sending a row as Alice");
ok((await q(`select data->>'name' n from public.splits where user_id=$1 and id='ppl'`, [A]))[0].n === 'PPL', 'her split is unchanged');
// Bob copies it into his own account
const src = (await as(B, () => q(`select data from public.splits where user_id=$1 and id='ppl'`, [A])))[0].data;
await put(B, 'copy1', { ...src, name: 'PPL (from @alice)', shared: false });
await put(B, 'copy1', { ...src, name: 'My PPL', shared: false, days: [] });
ok((await q(`select data->>'name' n from public.splits where user_id=$1 and id='ppl'`, [A]))[0].n === 'PPL', "editing Bob's copy doesn't change Alice's split");
ok((await sees(A, B)).length === 0, "Bob's copy isn't shared back to Alice");
// Unshare, delete, unfriend
await put(A, 'ppl', split('PPL', false));
ok((await sees(B, A)).length === 0, 'turning the switch off hides it from Bob right away');
await put(A, 'ppl', split('PPL', true));
ok(JSON.stringify(await sees(B, A)) === '["ppl"]', 'turning it back on shows it again');
await put(A, 'ppl', split('PPL', true), true);
ok((await sees(B, A)).length === 0, 'deleting the split hides it');
await put(A, 'ppl', split('PPL', true));
await as(A, () => q(`delete from public.friendships`));
ok((await sees(B, A)).length === 0, 'removing the friend hides it right away');
// Bob as requester, Alice as addressee: works both ways
await as(B, () => q(`select public.send_friend_request('alice')`));
await as(A, () => q(`update public.friendships set status='accepted' where addressee=$1`, [A]));
ok(JSON.stringify(await sees(B, A)) === '["ppl"]', 'it works whichever person sent the request');
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
