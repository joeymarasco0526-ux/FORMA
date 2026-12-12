// Checks the message rules. Alice is friends with Bob, Carol and Dave; Bob and
// Carol are not friends; Erin is a stranger to everyone.
// Run: node messages.mjs   (needs @electric-sql/pglite installed nearby or in NODE_PATH)
import { PGlite } from '@electric-sql/pglite';
import { STUB, migrations } from './setup.mjs';
const db = new PGlite();
const q = async (s, p) => (await db.query(s, p)).rows;
await db.exec(STUB);
for (const m of migrations()) await db.exec(m);
for (const m of migrations().slice(-1)) await db.exec(m); // safe to run twice
const id = n => `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`;
const A = id(1), B = id(2), C = id(3), D = id(4), E = id(5);
for (const [u, n] of [[A, 'alice'], [B, 'bob'], [C, 'carol'], [D, 'dave'], [E, 'erin']])
  await q(`insert into auth.users values ($1,$2,$3)`, [u, n + '@t.dev', JSON.stringify({ username: n })]);
let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log((c ? 'PASS ' : 'FAIL ') + m); };
const as = async (uid, fn) => {
  await db.exec('begin'); await db.exec(uid ? 'set local role authenticated' : 'set local role anon');
  if (uid) await db.query(`select set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: uid })]);
  try { const r = await fn(); await db.exec('commit'); return r; } catch (e) { await db.exec('rollback'); return { err: e.message }; }
};
const one = async (uid, s, p) => { const r = await as(uid, () => q(s, p)); return r.err ? r : r[0] && Object.values(r[0])[0]; };
const friends = async (x, y) => { await as(x, () => q(`select public.send_friend_request($1)`, [y])); await as(null, async () => {}); await q(`update public.friendships set status='accepted'`); };
for (const n of ['bob', 'carol', 'dave']) await friends(A, n);
const say = (uid, c, body, extra = '') => as(uid, () => q(`insert into public.messages (conversation_id, body${extra ? ', sender_id' : ''}) values ($1,$2${extra ? ',$3' : ''}) returning id, created_at`, extra ? [c, body, extra] : [c, body]));
const read = (uid, c) => as(uid, () => q(`select body, sender_id, deleted, edited_at from public.messages where conversation_id=$1 order by created_at`, [c]));
const chats = async uid => (await as(uid, () => q(`select public.my_chats() j`)))[0].j;

// ---- one-on-one chats ----
const dm = await one(A, `select public.start_chat($1)`, [B]);
ok(typeof dm === 'string', 'Alice starts a chat with her friend Bob');
ok(await one(A, `select public.start_chat($1)`, [B]) === dm && await one(B, `select public.start_chat($1)`, [A]) === dm, 'only one chat per pair: starting again (either way round) opens the same chat');
let r = await one(B, `select public.start_chat($1)`, [C]);
ok(!!r.err, "Bob can't start a chat with Carol (not friends)");
r = await one(E, `select public.start_chat($1)`, [A]);
ok(!!r.err, "Erin (a stranger) can't start a chat with Alice");
r = await as(A, () => q(`insert into public.conversations (is_group, dm_key) values (false, 'x:y') returning id`));
ok(!!r.err, "nobody can make a chat by hand, skipping the friend check");
r = await as(E, () => q(`insert into public.conversation_members (conversation_id, user_id) values ($1,$2)`, [dm, E]));
ok(!!r.err, "Erin can't add herself to someone else's chat");
r = await say(A, dm, 'Hey Bob, leg day?');
ok(!r.err && r.length === 1, 'Alice sends Bob a message');
r = await read(B, dm);
ok(r.length === 1 && r[0].body === 'Hey Bob, leg day?', 'Bob reads it');
for (const [who, u] of [['Carol', C], ['Erin', E]]) {
  const m = await read(u, dm), mem = await as(u, () => q(`select * from public.conversation_members where conversation_id=$1`, [dm])),
    cv = await as(u, () => q(`select * from public.conversations where id=$1`, [dm]));
  ok(m.length === 0 && mem.length === 0 && cv.length === 0, `${who} can't see the chat, who's in it, or its messages`);
}
r = await say(B, dm, 'pretending to be Alice', A);
ok(!!r.err, "Bob can't send a message as Alice");
r = await say(C, dm, 'let me in');
ok(!!r.err, "Carol can't post in Alice and Bob's chat");
r = await as(A, () => q(`insert into public.messages (conversation_id, body, created_at) values ($1,'from the past','2020-01-01') returning created_at`, [dm]));
ok(!r.err && new Date(r[0].created_at).getFullYear() >= 2026, "the server sets the time: a message can't be backdated");
ok(!!(await say(A, dm, 'x'.repeat(2001))).err && !(await say(A, dm, 'x'.repeat(2000))).err, 'messages are limited to 2,000 characters');
ok(!!(await say(A, dm, '   ')).err, "blank messages aren't allowed");

// ---- unread and read ----
let cb = await chats(B);
ok(cb.length === 1 && cb[0].unread === true && cb[0].last.body === 'x'.repeat(200), 'Bob’s list shows the chat as unread with a preview');
ok(!JSON.stringify(cb).includes('@t.dev'), 'the chat list never includes anyone’s email');
await as(B, () => q(`select public.mark_read($1)`, [dm]));
cb = await chats(B);
const ca = await chats(A);
ok(cb[0].unread === false && ca[0].people.find(p => p.id === B).read >= ca[0].last.at, 'after Bob opens it, it’s read, and Alice can see that (for “Read”)');
ok((await chats(A))[0].unread === false, 'your own messages never count as unread');
r = await as(B, () => q(`update public.conversation_members set last_read_at='2099-01-01' where user_id=$1 returning 1`, [B]));
ok(!!r.err, "read times can only be set by the server, not faked");

// ---- edit and delete ----
const [mid] = await as(A, () => q(`select id from public.messages where conversation_id=$1 and body like 'Hey%'`, [dm]));
r = await as(B, () => q(`update public.messages set body='hacked' where id=$1 returning 1`, [mid.id]));
ok(Array.isArray(r) && r.length === 0, "Bob can't edit Alice's message");
r = await as(B, () => q(`update public.messages set deleted=true where id=$1 returning 1`, [mid.id]));
ok(Array.isArray(r) && r.length === 0, "Bob can't delete Alice's message");
r = await as(B, () => q(`delete from public.messages where id=$1 returning 1`, [mid.id]));
ok(!!r.err, 'nobody can hard-delete messages');
r = await as(A, () => q(`update public.messages set body='Hey Bob, leg day tomorrow?' where id=$1 returning edited_at`, [mid.id]));
ok(!r.err && r[0].edited_at, 'Alice edits her own message and it’s marked edited');
await db.exec(`set session_replication_role = replica`); await q(`update public.messages set created_at = now() - interval '16 minutes' where id=$1`, [mid.id]); await q(`update public.conversation_members set joined_at = now() - interval '1 hour' where conversation_id=$1`, [dm]); await db.exec(`set session_replication_role = origin`);
r = await as(A, () => q(`update public.messages set body='too late' where id=$1 returning 1`, [mid.id]));
ok(!!r.err && /edit_window/.test(r.err), 'editing is only allowed for 15 minutes');
r = await as(A, () => q(`update public.messages set deleted=true where id=$1 returning body, deleted`, [mid.id]));
ok(!r.err && r[0].deleted && r[0].body === '', 'Alice deletes her message: its text is wiped from the database');
r = await as(A, () => q(`update public.messages set deleted=false, body='back' where id=$1 returning 1`, [mid.id]));
ok(!!r.err, "a deleted message can't be brought back");

// ---- groups ----
const g = await one(A, `select public.create_group('Leg Day', $1)`, [[B, C]]);
ok(typeof g === 'string', 'Alice makes a group with Bob and Carol (both her friends)');
r = await one(B, `select public.create_group('Nope', $1)`, [[A, C]]);
ok(!!r.err, "Bob can't put Carol in a group (they're not friends)");
ok(!!(await one(A, `select public.create_group('Solo', $1)`, [[B]])).err, 'a group needs at least 2 other people');
ok(!!(await one(A, `select public.create_group('   ', $1)`, [[B, C]])).err, 'a group needs a name');
await say(A, g, 'Welcome!'); await say(C, g, 'Thanks!');
ok((await read(B, g)).length === 2, 'everyone in the group reads its messages');
ok((await read(D, g)).length === 0 && (await read(E, g)).length === 0, "people outside the group can't read it");
r = await as(B, () => q(`update public.conversations set name='Bob rules' where id=$1 returning 1`, [g]));
ok(Array.isArray(r) && r.length === 0, "Bob (not an admin) can't rename the group");
r = await as(A, () => q(`update public.conversations set name='Leg Day Crew' where id=$1 returning name`, [g]));
ok(!r.err && r[0].name === 'Leg Day Crew', 'Alice (admin) renames it');
r = await as(A, () => q(`update public.conversations set name=$2 where id=$1 returning 1`, [dm, 'renamed DM']));
ok(!!r.err || r.length === 0, "one-on-one chats can't be renamed");
ok(!!(await one(B, `select public.add_to_group($1,$2)`, [g, [D]])).err, "Bob (not an admin) can't add people");
ok(!!(await one(A, `select public.add_to_group($1,$2)`, [g, [E]])).err, "Alice can't add Erin (not her friend)");
ok(await one(A, `select public.add_to_group($1,$2)`, [g, [D]]) === 1, 'Alice adds her friend Dave');
ok((await read(D, g)).length === 0, 'Dave doesn’t see messages from before he joined');
await say(B, g, 'Hi Dave');
ok((await read(D, g)).length === 1, 'Dave sees new messages');
r = await as(B, () => q(`delete from public.conversation_members where conversation_id=$1 and user_id=$2 returning 1`, [g, C]));
ok(Array.isArray(r) && r.length === 0, "Bob (not an admin) can't remove Carol");
r = await as(A, () => q(`delete from public.conversation_members where conversation_id=$1 and user_id=$2 returning 1`, [g, D]));
ok(Array.isArray(r) && r.length === 1, 'Alice (admin) removes Dave');
await say(A, g, 'after Dave left');
ok((await read(D, g)).length === 0 && !!(await say(D, g, 'still here?')).err, 'Dave can no longer read or post in the group');
r = await as(B, () => q(`delete from public.conversation_members where conversation_id=$1 and user_id=$2 returning 1`, [g, B]));
ok(Array.isArray(r) && r.length === 1, 'Bob leaves the group');
r = await as(A, () => q(`delete from public.conversation_members where conversation_id=$1 and user_id=$2 returning 1`, [dm, A]));
ok(Array.isArray(r) && r.length === 0, 'a one-on-one chat can’t be “left” (it’s deleted for you instead)');
await as(A, () => q(`delete from public.conversation_members where conversation_id=$1 and user_id=$2`, [g, A]));
ok((await q(`select role from public.conversation_members where conversation_id=$1 and user_id=$2`, [g, C]))[0]?.role === 'admin', 'when the admin leaves, the next member becomes admin');
await as(C, () => q(`delete from public.conversation_members where conversation_id=$1 and user_id=$2`, [g, C]));
ok((await q(`select 1 from public.conversations where id=$1`, [g])).length === 0, 'when everyone has left, the group is deleted');

// 20 people at most
const many = [];
for (let i = 10; i < 30; i++) { const u = id(i); many.push(u); await q(`insert into auth.users values ($1,$2,$3)`, [u, `u${i}@t.dev`, JSON.stringify({ username: 'user' + i })]); await friends(A, 'user' + i); }
ok(!!(await one(A, `select public.create_group('Too big', $1)`, [many])).err, 'a group can’t start with more than 20 people');
const big = await one(A, `select public.create_group('Big', $1)`, [many.slice(0, 19)]);
ok(typeof big === 'string', 'a group of 20 is fine');
ok(/group_full/.test((await one(A, `select public.add_to_group($1,$2)`, [big, [many[19]]])).err || ''), 'adding a 21st person is refused');

// ---- blocking ----
const g2 = await one(A, `select public.create_group('Morning lifts', $1)`, [[B, C]]);
await as(B, () => q(`insert into public.blocks (blocked) values ($1)`, [A]));
ok((await as(A, () => q(`select * from public.blocks`))).length === 0, "Alice can't see that Bob blocked her");
ok(!!(await say(A, dm, 'you there?')).err, "Alice can't message Bob after he blocks her");
ok(!!(await say(B, dm, 'bye')).err, 'Bob can’t message Alice in that chat either while she’s blocked');
await say(A, g2, 'group hello'); await say(C, g2, 'from Carol');
r = await read(B, g2);
ok(r.length === 1 && r[0].sender_id === C, 'in a group, Bob no longer sees Alice’s messages');
ok(!(await chats(B)).some(c => c.id === dm), 'Bob’s one-on-one chat with Alice is hidden from his list');
ok(!!(await one(A, `select public.create_group('Again', $1)`, [[B, D]])).err && !!(await one(A, `select public.start_chat($1)`, [B])).err, "Alice can't add Bob to a group or start a new chat with him");
r = await as(A, () => q(`delete from public.blocks where blocked=$1 returning 1`, [A]));
ok(Array.isArray(r) && r.length === 0, "Alice can't remove Bob's block");
await as(B, () => q(`delete from public.blocks where blocked=$1`, [A]));
ok(!(await say(A, dm, 'unblocked?')).err, 'after Bob unblocks her, Alice can message him again');

// ---- friends removed ----
await as(B, () => q(`delete from public.friendships where requester=$1 and addressee=$2`, [A, B]));
ok(!!(await say(A, dm, 'still friends?')).err, 'after they stop being friends, neither can send in their chat');

// ---- hide a chat ----
const dmc = await one(A, `select public.start_chat($1)`, [C]);
await say(A, dmc, 'hi Carol');
await as(C, () => q(`select public.hide_chat($1)`, [dmc]));
let cc = (await chats(C)).find(c => c.id === dmc);
ok(cc && !cc.last && !cc.unread && (await as(C, () => q(`select count(*)::int n from public.messages where conversation_id=$1 and created_at > (select cleared_at from public.conversation_members where conversation_id=$1 and user_id=$2)`, [dmc, C])))[0].n === 0, 'Carol deletes the chat: it’s empty for her (Alice still has it)');
ok((await read(A, dmc)).length === 1, '…and Alice’s copy is untouched');
await say(A, dmc, 'are you there?');
cc = (await chats(C)).find(c => c.id === dmc);
ok(cc.last && cc.last.body === 'are you there?' && cc.unread, 'a new message brings it back for Carol');

// ---- reports ----
const [cm] = await as(C, () => q(`select id from public.messages where conversation_id=$1 order by created_at desc limit 1`, [dmc]));
r = await as(C, () => q(`insert into public.reports (reported, conversation_id, message_id, reason) values ($1,$2,$3,'spam')`, [A, dmc, cm.id]));
ok(!r.err, 'Carol reports a message from Alice');
ok(!!(await as(C, () => q(`select * from public.reports`))).err, "nobody can read reports (they're for the app owner)");
r = await as(E, () => q(`insert into public.reports (reported, conversation_id, message_id, reason) values ($1,$2,$3,'spam')`, [A, dmc, cm.id]));
ok(!!r.err, "Erin can't report a message in a chat she isn't in");
r = await as(C, () => q(`insert into public.reports (reporter, reported, reason) values ($1,$2,'other')`, [B, A]));
ok(!!r.err, "Carol can't file a report in Bob's name");

// ---- spam limit ----
const dmd = await one(A, `select public.start_chat($1)`, [D]);
let sent = 0; for (let i = 0; i < 32; i++) if (!(await say(D, dmd, 'spam ' + i)).err) sent++;
ok(sent === 30, `at most 30 messages a minute per person (sent ${sent} of 32)`);

// ---- logged out ----
r = await as(null, () => q(`select * from public.messages`));
ok(!!r.err || r.length === 0, 'logged-out visitors see no messages');
r = await as(null, () => q(`select public.my_chats()`));
ok(!!r.err, "logged-out visitors can't list chats");

// ---- photos of people in my groups ----
await q(`insert into storage.objects (bucket_id,name,owner,data) values ('avatars',$1,$2,'\\x00')`, [many[0] + '/avatar.jpg', many[0]]);
r = await as(many[1], () => q(`select name from storage.objects where name=$1`, [many[0] + '/avatar.jpg']));
ok(r.length === 1, 'people in the same group can see each other’s photo, even if they aren’t friends');
r = await as(E, () => q(`select name from storage.objects where name=$1`, [many[0] + '/avatar.jpg']));
ok(r.length === 0, 'a stranger still can’t');

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
