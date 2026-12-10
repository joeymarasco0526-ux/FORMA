// Checks the friends, profile and photo rules with three accounts.
// Run: node friends.mjs   (needs @electric-sql/pglite installed nearby or in NODE_PATH)
import { PGlite } from '@electric-sql/pglite';
import { STUB, migrations } from './setup.mjs';
const db = new PGlite();
const q = async (s, p) => (await db.query(s, p)).rows;
await db.exec(STUB);
const ms = migrations();
await db.exec(ms[0]);
const A = 'aaaaaaaa-0000-0000-0000-000000000001', B = 'bbbbbbbb-0000-0000-0000-000000000002', C = 'cccccccc-0000-0000-0000-000000000003';
// A signs up before the friends update exists (like your real account).
await q(`insert into auth.users values ($1,'a@t.dev','{"username":"alice"}')`, [A]);
for (const m of ms.slice(1)) { await db.exec(m); await db.exec(m); } // safe to run twice
await q(`insert into auth.users values ($1,'b@t.dev','{"username":"bob"}')`, [B]);
await q(`insert into auth.users values ($1,'c@t.dev','{"username":"carol"}')`, [C]);
let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log((c ? 'PASS ' : 'FAIL ') + m); };
const as = async (uid, fn) => {
  await db.exec('begin'); await db.exec(uid ? 'set local role authenticated' : 'set local role anon');
  if (uid) await db.query(`select set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: uid })]);
  try { const r = await fn(); await db.exec('commit'); return r; } catch (e) { await db.exec('rollback'); return { err: e.message }; }
};
const codes = Object.fromEntries((await q('select username, invite_code from public.profiles')).map(r => [r.username, r.invite_code]));
ok(Object.values(codes).every(c => /^[A-HJ-NP-Z2-9]{6}$/.test(c)) && new Set(Object.values(codes)).size === 3, 'everyone has a unique 6-character invite code (existing account too): ' + JSON.stringify(codes));
// Looking people up
let r = await as(C, () => q('select * from public.profiles'));
ok(r.length === 1 && r[0].id === C, "Carol can't list or browse everyone (sees only herself)");
r = await as(C, () => q(`select * from public.find_profile('@Alice')`));
ok(r.length === 1 && r[0].username === 'alice' && !('invite_code' in r[0]) && !('id' in r[0]), 'exact username lookup finds one person, without their id or code');
r = await as(C, () => q(`select * from public.find_profile($1)`, [codes.bob.toLowerCase()]));
ok(r.length === 1 && r[0].username === 'bob', 'invite code lookup works (any letter case)');
r = await as(C, () => q(`select * from public.find_profile('ali')`));
ok(r.length === 0, 'partial names find nobody');
r = await as(null, () => q(`select * from public.find_profile('alice')`));
ok(!!r.err, "logged-out visitors can't look anyone up");
// Requests
const send = (u, x) => as(u, async () => (await q('select public.send_friend_request($1) s', [x]))[0].s);
ok(await send(A, 'bob') === 'sent', 'Alice sends Bob a request by username');
ok(await send(A, 'BOB') === 'already_sent', 'sending again says already sent');
ok(await send(A, 'alice') === 'self', "Alice can't friend herself");
ok(await send(A, 'nobody_here') === 'not_found', 'unknown username: not found');
ok(await send(C, codes.alice) === 'sent', 'Carol sends Alice a request by invite code');
r = await as(A, () => q(`insert into public.friendships (requester, addressee) values ($1,$1)`, [A]));
ok(!!r.err, 'a self-friendship row is blocked by the database too');
r = await as(B, () => q(`insert into public.friendships (requester, addressee) values ($1,$2)`, [B, A]));
ok(!!r.err, 'a duplicate pair (the other way round) is blocked');
r = await as(C, () => q(`insert into public.friendships (requester, addressee, status) values ($1,$2,'accepted')`, [C, B]));
ok(!!r.err, "Carol can't create an already-accepted friendship");
r = await as(C, () => q(`insert into public.friendships (requester, addressee) values ($1,$2)`, [A, B]));
ok(!!r.err, "Carol can't send a request pretending to be Alice");
// Seeing requests
const fr = async u => (await as(u, () => q('select requester, addressee, status from public.friendships'))).map(f => `${f.requester[0]}>${f.addressee[0]}:${f.status}`).sort().join(' ');
ok(await fr(A) === 'a>b:pending c>a:pending', 'Alice sees her sent and received requests');
ok(await fr(B) === 'a>b:pending', "Bob sees only Alice's request to him");
ok(await fr(C) === 'c>a:pending', "Carol sees only her own request, nothing between Alice and Bob");
r = await as(B, () => q('select username from public.profiles order by 1'));
ok(r.map(x => x.username).join() === 'alice,bob', "Bob can see Alice's profile because she asked him");
// Accepting
r = await as(A, () => q(`update public.friendships set status='accepted' where addressee=$1 returning *`, [B]));
ok(Array.isArray(r) && r.length === 0, "Alice can't accept her own request to Bob");
r = await as(C, () => q(`update public.friendships set status='accepted' where requester=$1 and addressee=$2 returning *`, [A, B]));
ok(Array.isArray(r) && r.length === 0, "Carol can't accept a request between other people");
r = await as(B, () => q(`update public.friendships set addressee=$1 where requester=$2 returning *`, [C, A]));
ok(!!r.err, "nobody can change who a request is from or to");
r = await as(B, () => q(`update public.friendships set status='accepted' where requester=$1 returning *`, [A]));
ok(Array.isArray(r) && r.length === 1, 'Bob accepts Alice');
ok(await send(A, 'bob') === 'friends', 'asking again now says already friends');
// Decline / cancel
r = await as(B, () => q(`delete from public.friendships where requester=$1 and addressee=$2 returning *`, [C, A]));
ok(Array.isArray(r) && r.length === 0, "Bob can't delete Carol's request to Alice");
r = await as(A, () => q(`delete from public.friendships where requester=$1 returning *`, [C]));
ok(Array.isArray(r) && r.length === 1, 'Alice declines Carol');
ok(await send(C, 'alice') === 'sent', 'Carol asks again');
r = await as(C, () => q(`delete from public.friendships where requester=$1 returning *`, [C]));
ok(Array.isArray(r) && r.length === 1, 'Carol cancels her request');
ok(await send(C, 'bob') === 'sent' && await send(B, 'carol') === 'accepted', 'if both ask each other, the second request accepts the first');
// Profiles
r = await as(A, () => q(`update public.profiles set display_name='Alice A', avatar_url=$1 where id=$2 returning display_name`, [A + '/avatar.jpg?v=1', A]));
ok(Array.isArray(r) && r[0].display_name === 'Alice A', 'Alice sets her name and photo');
r = await as(A, () => q(`update public.profiles set avatar_url=$1 where id=$2 returning *`, [B + '/avatar.jpg', A]));
ok(!!r.err, "Alice's photo address can't point into someone else's folder");
r = await as(A, () => q(`update public.profiles set username='queen' where id=$1`, [A]));
ok(!!r.err, "usernames can't be changed by hand");
r = await as(A, () => q(`update public.profiles set invite_code='AAAAAA' where id=$1`, [A]));
ok(!!r.err, "invite codes can't be changed by hand");
r = await as(A, () => q(`update public.profiles set display_name='hacked' where id=$1 returning *`, [B]));
ok(Array.isArray(r) && r.length === 0, "Alice can't edit Bob's profile");
// Photos
const up = (u, owner) => as(u, () => q(`insert into storage.objects (bucket_id, name, data) values ('avatars', $1, '\\x00') on conflict (bucket_id, name) do update set data = excluded.data returning name`, [owner + '/avatar.jpg']));
r = await up(A, A); ok(Array.isArray(r) && r.length === 1, 'Alice uploads her photo');
r = await up(A, A); ok(Array.isArray(r) && r.length === 1, 'Alice replaces her photo');
r = await up(C, A); ok(!!r.err || r.length === 0, "Carol can't upload into Alice's folder");
r = await up(C, C); ok(Array.isArray(r) && r.length === 1, 'Carol uploads her own photo');
const see = (u, owner) => as(u, async () => (await q(`select name from storage.objects where bucket_id='avatars' and name=$1`, [owner + '/avatar.jpg'])).length);
ok(await see(A, A) === 1, 'Alice sees her own photo');
ok(await see(B, A) === 1, "Bob (friend) sees Alice's photo");
ok(await see(C, A) === 0, "Carol (not a friend) can't see Alice's photo");
ok(await see(A, C) === 0, "Alice can't see Carol's photo");
{ const z = await see(null, A); ok(z === 0 || !!(z && z.err), 'logged-out visitors have no storage access'); }
r = await as(C, () => q(`delete from storage.objects where name=$1 returning *`, [A + '/avatar.jpg']));
ok(Array.isArray(r) && r.length === 0, "Carol can't delete Alice's photo");
r = await as(A, () => q(`update public.profiles set avatar_url=null where id=$1 returning avatar_url`, [A]));
ok(Array.isArray(r) && r.length === 1 && r[0].avatar_url === null, 'Alice can clear her own photo address');
r = await as(B, () => q(`update public.profiles set avatar_url=null where id=$1 returning *`, [A]));
ok(Array.isArray(r) && r.length === 0, "Bob (a friend) can't clear Alice's photo address");
r = await as(B, () => q(`delete from storage.objects where name=$1 returning *`, [A + '/avatar.jpg']));
ok(Array.isArray(r) && r.length === 0, "Bob (a friend) can't delete Alice's photo file");
r = await as(A, () => q(`delete from storage.objects where name=$1 returning *`, [A + '/avatar.jpg']));
ok(Array.isArray(r) && r.length === 1, 'Alice deletes her own photo file');
ok(await see(B, A) === 0, 'the deleted photo is gone for her friend too');
// Carol vs Alice/Bob after all that
ok(await fr(C) === 'c>b:accepted', "Carol only sees her own friendship with Bob, never Alice and Bob's");
r = await as(C, () => q('select username from public.profiles order by 1'));
ok(r.map(x => x.username).join() === 'bob,carol', "Carol sees Bob's profile (her friend) and not Alice's");
// Removing
r = await as(A, () => q(`delete from public.friendships where addressee=$1 returning *`, [B]));
ok(Array.isArray(r) && r.length === 1, 'Alice removes Bob');
ok(await see(B, A) === 0, "after removal Bob can't see Alice's photo any more");
r = await as(B, () => q('select username from public.profiles order by 1'));
ok(!r.map(x => x.username).includes('alice'), "and can't see her profile");
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
