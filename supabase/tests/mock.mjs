// Local stand-in for Supabase (auth + the REST calls FORMA makes), backed by
// PGlite running the real migration so Row Level Security is the real thing.
import { PGlite } from '@electric-sql/pglite';
import http from 'http'; import crypto from 'crypto';
import { STUB, migrations } from './setup.mjs';
const db = new PGlite();
await db.exec(STUB);
for (const m of migrations()) await db.exec(m);
// Realtime: changes to these tables are announced, then sent to each
// connected person who is allowed to see them (like Supabase Realtime).
await db.exec(`create or replace function public._rt() returns trigger language plpgsql as $f$ begin
  perform pg_notify('rt', json_build_object('table', TG_TABLE_NAME, 'type', TG_OP,
    'record', case when TG_OP = 'DELETE' then null else row_to_json(NEW) end,
    'old_record', case when TG_OP = 'INSERT' then null else row_to_json(OLD) end)::text);
  return null; end $f$;
  revoke all on function public._rt() from anon, authenticated;
  create trigger _rt after insert or update or delete on public.messages for each row execute function public._rt();
  create trigger _rt after insert or update or delete on public.conversation_members for each row execute function public._rt();
  create trigger _rt after insert or update or delete on public.conversations for each row execute function public._rt();`);
const sockets = new Set();
let rtOff = false;
await db.listen('rt', async raw => {
  if (rtOff) return;
  const d = JSON.parse(raw), rec = d.record || d.old_record || {};
  for (const ws of sockets) {
    if (!ws.uid || !ws.joined) continue;
    let see = d.type === 'DELETE';
    if (!see) see = (await as(ws.uid, () => db.query(d.table === 'messages' ? 'select 1 from public.messages where id=$1'
      : 'select public.is_chat_member($1) v', [d.table === 'messages' ? rec.id : d.table === 'conversations' ? rec.id : rec.conversation_id]))).rows.some(r => r.v !== false);
    if (see) wsSend(ws, { topic: ws.topic, event: 'postgres_changes', ref: null, payload: { ids: [1], data: { schema: 'public', table: d.table, type: d.type,
      commit_timestamp: new Date().toISOString(), record: d.type === 'DELETE' ? {} : d.record, old_record: d.type === 'INSERT' ? {} : d.old_record, columns: [], errors: null } } });
  }
});
function wsSend(ws, obj) {
  const b = Buffer.from(JSON.stringify(obj)), n = b.length;
  const h = n < 126 ? Buffer.from([0x81, n]) : n < 65536 ? Buffer.from([0x81, 126, n >> 8, n & 255]) : Buffer.concat([Buffer.from([0x81, 127, 0, 0, 0, 0]), Buffer.from([n >>> 24, (n >> 16) & 255, (n >> 8) & 255, n & 255])]);
  try { ws.sock.write(Buffer.concat([h, b])); } catch {}
}
function wsMessage(ws, msg) {
  const reply = (status, response = {}) => wsSend(ws, { topic: msg.topic, event: 'phx_reply', ref: msg.ref, payload: { status, response } });
  if (msg.event === 'heartbeat') return reply('ok');
  const who = t => { const k = toks.get(t || ''); return k && k.exp > Date.now() ? k.uid : null; };
  if (msg.event === 'phx_join') {
    ws.uid = who(msg.payload && msg.payload.access_token); ws.topic = msg.topic;
    if (!ws.uid) return reply('error', { reason: 'Invalid token' });
    ws.joined = true; reply('ok', { postgres_changes: ((msg.payload.config || {}).postgres_changes || []).map((c, i) => Object.assign({ id: i + 1 }, c)) });
    return wsSend(ws, { topic: msg.topic, event: 'system', ref: null, payload: { status: 'ok', message: 'Subscribed to PostgreSQL', extension: 'postgres_changes', channel: msg.topic.replace(/^realtime:/, '') } });
  }
  if (msg.event === 'access_token') { const u = who(msg.payload && msg.payload.access_token); if (u) ws.uid = u; return; }
  if (msg.event === 'phx_leave') { ws.joined = false; return reply('ok'); }
}
const CONFIRM = process.env.CONFIRM === '1';
const pw = new Map(), toks = new Map(), refresh = new Map(), confirmed = new Set();
let offline = false, down = 0, slow = 0;
const MIN_PW = +process.env.MIN_PW || 8;
const session = (u) => {
  const at = 'at-' + crypto.randomUUID(), rt = 'rt-' + crypto.randomUUID();
  toks.set(at, { uid: u.id, rt, exp: Date.now() + (+process.env.TTL || 3600) * 1000 }); refresh.set(rt, u.id);
  return { access_token: at, refresh_token: rt, token_type: 'bearer', expires_in: +process.env.TTL || 3600, expires_at: Math.floor(Date.now() / 1000) + (+process.env.TTL || 3600), user: u };
};
const userRow = async id => { const r = (await db.query('select id,email,raw_user_meta_data from auth.users where id=$1', [id])).rows[0]; return r && { id: r.id, email: r.email, user_metadata: r.raw_user_meta_data }; };
let lock = Promise.resolve();
const serial = fn => { const p = lock.then(fn, fn); lock = p.catch(() => {}); return p; };
const as = (uid, fn) => serial(() => asNow(uid, fn));
async function asNow(uid, fn) {
  await db.exec('begin'); await db.exec(uid ? 'set local role authenticated' : 'set local role anon');
  if (uid) await db.query(`select set_config('request.jwt.claims',$1,true)`, [JSON.stringify({ sub: uid })]);
  try { const r = await fn(); await db.exec('commit'); return r; } catch (e) { await db.exec('rollback'); throw e; }
}
const send = (res, st, body) => { res.writeHead(st, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'apikey, authorization, content-type, prefer, x-upsert, cache-control', 'Access-Control-Allow-Methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS' }); res.end(body === undefined ? '' : JSON.stringify(body)); };
const log = [];
const dates = r => { for (const k in r) if (r[k] instanceof Date) r[k] = r[k].toISOString().replace('Z', '+00:00'); return r; };
function filters(url, where, args) {
  for (const [k, v] of url.searchParams) {
    if (['select', 'order', 'limit', 'offset', 'on_conflict'].includes(k)) continue;
    let mm = v.match(/^gt\.(.*)$/);
    if (mm) { args.push(mm[1]); where.push(`"${k}" > $${args.length}`); continue; }
    mm = v.match(/^(lt|gte|lte)\.(.*)$/);
    if (mm) { args.push(mm[2]); where.push(`"${k}" ${{ lt: '<', gte: '>=', lte: '<=' }[mm[1]]} $${args.length}`); continue; }
    if (v === 'is.null') { where.push(`"${k}" is null`); continue; }
    mm = v.match(/^eq\.(.*)$/);
    if (mm) { args.push(mm[1]); where.push(`"${k}"::text = $${args.length}`); continue; }
    mm = v.match(/^in\.\((.*)\)$/);
    if (mm) { args.push(mm[1].split(',')); where.push(`"${k}"::text = any($${args.length}::text[])`); }
  }
}
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x'); const chunks = []; for await (const c of req) chunks.push(c);
  const buf = Buffer.concat(chunks); const p = url.pathname;
  let body = {}; if (!p.startsWith('/storage/') && buf.length) body = JSON.parse(buf.toString());
  if (req.method === 'OPTIONS') return send(res, 204);
  if (p.startsWith('/debug/')) {
    if (p === '/debug/offline') { offline = url.searchParams.get('v') === '1'; if (offline) for (const ws of sockets) ws.sock.destroy(); return send(res, 200, { offline }); }
    if (p === '/debug/log') return send(res, 200, log.slice(-40));
    if (p === '/debug/rows') return send(res, 200, (await db.query(`select 'workouts' t, u.email, w.id, w.deleted, w.updated_at, w.data from public.workouts w join auth.users u on u.id=w.user_id
      union all select 'splits', u.email, s.id, s.deleted, s.updated_at, s.data from public.splits s join auth.users u on u.id=s.user_id
      union all select 'settings', u.email, s.id, s.deleted, s.updated_at, s.data from public.settings s join auth.users u on u.id=s.user_id order by 1,2,3`)).rows);
    if (p === '/debug/profiles') return send(res, 200, (await db.query('select p.username, p.display_name, p.avatar_url, p.invite_code, u.email from public.profiles p join auth.users u on u.id=p.id')).rows);
    if (p === '/debug/friendships') return send(res, 200, (await db.query('select a.username requester, b.username addressee, f.status from public.friendships f join public.profiles a on a.id=f.requester join public.profiles b on b.id=f.addressee order by f.id')).rows);
    if (p === '/debug/objects') return send(res, 200, (await db.query('select name, length(data) bytes from storage.objects')).rows);
    if (p === '/debug/down') { down = +url.searchParams.get('v') || 0; return send(res, 200, { down }); }
    if (p === '/debug/slow') { slow = +url.searchParams.get('ms') || 0; return send(res, 200, { slow }); }
    if (p === '/debug/sessions') { const c = {}; for (const v of toks.values()) c[v.uid] = (c[v.uid] || 0) + 1; return send(res, 200, c); }
    // Everything still linked to an account id, table by table (for the delete-account test).
    if (p === '/debug/leftover') {
      const id = url.searchParams.get('uid'), q = async (sql) => +(await db.query(sql, [id])).rows[0].n;
      return send(res, 200, {
        auth_users: await q('select count(*) n from auth.users where id=$1'),
        profiles: await q('select count(*) n from public.profiles where id=$1'),
        workouts: await q('select count(*) n from public.workouts where user_id=$1'),
        splits: await q('select count(*) n from public.splits where user_id=$1'),
        settings: await q('select count(*) n from public.settings where user_id=$1'),
        friendships: await q('select count(*) n from public.friendships where requester=$1 or addressee=$1'),
        conversation_members: await q('select count(*) n from public.conversation_members where user_id=$1'),
        conversations_created_or_keyed: await q(`select count(*) n from public.conversations where created_by=$1 or dm_key like '%'||$1::text||'%'`),
        messages_sent: await q('select count(*) n from public.messages where sender_id=$1'),
        blocks: await q('select count(*) n from public.blocks where blocker=$1 or blocked=$1'),
        reports: await q('select count(*) n from public.reports where reporter=$1 or reported=$1'),
        photos: await q(`select count(*) n from storage.objects where bucket_id='avatars' and name like $1::text||'/%'`),
      });
    }
    if (p === '/debug/confirm') { const r = (await db.query('select id from auth.users where email=$1', [url.searchParams.get('email')])).rows[0]; if (r) confirmed.add(r.id); return send(res, 200, { ok: !!r }); }
    if (p === '/debug/realtime') { rtOff = url.searchParams.get('v') === '0'; if (rtOff) for (const ws of sockets) ws.sock.destroy(); return send(res, 200, { realtime: !rtOff, sockets: sockets.size }); }
    if (p === '/debug/expire') { for (const v of toks.values()) v.exp = 0; return send(res, 200, {}); }
  }
  if (offline) { req.socket.destroy(); return; }
  if (slow) await new Promise(r => setTimeout(r, slow));
  if (down) return send(res, down, { message: 'Service unavailable' });
  log.push(req.method + ' ' + p + url.search.slice(0, 80));
  const bearer = (req.headers.authorization || '').replace(/^Bearer /, ''); const tk = toks.get(bearer);
  const uid = tk && tk.exp > Date.now() ? tk.uid : null;
  try {
    if (p === '/auth/v1/signup') {
      const u = (body.data || {}).username;
      if ((body.password || '').length < MIN_PW) return send(res, 422, { error_code: 'weak_password', msg: `Password should be at least ${MIN_PW} characters.` });
      // With email confirmation on, Supabase answers the same way whether or not the email is taken.
      if ((await db.query('select 1 from auth.users where email=$1', [body.email])).rows.length) return CONFIRM ? send(res, 200, { id: crypto.randomUUID(), email: body.email, identities: [] }) : send(res, 422, { code: 422, error_code: 'user_already_exists', msg: 'User already registered' });
      const id = crypto.randomUUID();
      try { await db.query('insert into auth.users values ($1,$2,$3)', [id, body.email, JSON.stringify({ username: u })]); }
      catch (e) { return send(res, 500, { code: 500, error_code: 'unexpected_failure', msg: 'Database error saving new user' }); }
      pw.set(body.email, body.password);
      const user = await userRow(id);
      if (CONFIRM) return send(res, 200, user);
      confirmed.add(id); return send(res, 200, session(user));
    }
    if (p === '/auth/v1/token' && url.searchParams.get('grant_type') === 'password') {
      const r = (await db.query('select id from auth.users where email=$1', [body.email])).rows[0];
      if (!r || pw.get(body.email) !== body.password) return send(res, 400, { code: 400, error_code: 'invalid_credentials', msg: 'Invalid login credentials' });
      if (CONFIRM && !confirmed.has(r.id)) return send(res, 400, { code: 400, error_code: 'email_not_confirmed', msg: 'Email not confirmed' });
      return send(res, 200, session(await userRow(r.id)));
    }
    if (p === '/auth/v1/token' && url.searchParams.get('grant_type') === 'refresh_token') {
      const id = refresh.get(body.refresh_token); if (!id) return send(res, 400, { error_code: 'refresh_token_not_found', msg: 'Invalid Refresh Token' });
      refresh.delete(body.refresh_token); return send(res, 200, session(await userRow(id)));
    }
    if (p === '/auth/v1/user') { if (!uid) return send(res, 401, { msg: 'bad jwt' }); if (req.method === 'PUT') {
      if (body.data && typeof body.data === 'object') await serial(() => db.query(`update auth.users set raw_user_meta_data = coalesce(raw_user_meta_data,'{}'::jsonb) || $2::jsonb where id=$1`, [uid, JSON.stringify(body.data)]));
      if ('password' in body) { if ((body.password || '').length < MIN_PW) return send(res, 422, { error_code: 'weak_password', msg: 'Password too short' }); const u = await userRow(uid); pw.set(u.email, body.password); } } return send(res, 200, await userRow(uid)); }
    if (p === '/auth/v1/logout') {
      if (url.searchParams.get('scope') === 'others') {  // sign out every other session of this account
        if (!uid) return send(res, 401, { msg: 'bad jwt' });
        for (const [k, v] of toks) if (v.uid === uid && k !== bearer) toks.delete(k);
        for (const [k, v] of refresh) if (v === uid && k !== tk.rt) refresh.delete(k);
        return send(res, 204);
      }
      toks.delete(bearer); return send(res, 204);
    }
    if (p === '/auth/v1/recover') return send(res, 200, {});
    // Stand-in for the delete-account Edge Function (same checks and steps).
    if (p === '/functions/v1/delete-account' && req.method === 'POST') {
      if (!uid) return send(res, 401, { error: 'not_signed_in' });
      if (body.confirm !== 'DELETE') return send(res, 400, { error: 'type_delete' });
      const u = await userRow(uid);
      if (!body.password || pw.get(u.email) !== body.password) return send(res, 403, { error: 'wrong_password' });
      await serial(async () => {
        await db.query(`delete from storage.objects where bucket_id='avatars' and name like $1`, [uid + '/%']);
        await db.query('select public.delete_account_data($1)', [uid]);
        await db.query('delete from auth.users where id=$1', [uid]);
      });
      pw.delete(u.email); confirmed.delete(uid);
      for (const [k, v] of toks) if (v.uid === uid) toks.delete(k);
      for (const [k, v] of refresh) if (v === uid) refresh.delete(k);
      return send(res, 200, { ok: true });
    }
    if (bearer && !uid && p.startsWith('/rest/')) return send(res, 401, { code: 'PGRST301', message: 'JWT expired' });
    const rpc = p.match(/^\/rest\/v1\/rpc\/(\w+)$/);
    if (rpc) {
      const fn = rpc[1], keys = Object.keys(body);
      const call = `public.${fn}(${keys.map((k, i) => `${k} => $${i + 1}`).join(',')})`;
      const tableFn = fn === 'find_profile';
      const r = await as(uid, () => db.query(tableFn ? `select * from ${call}` : `select ${call} as v`, keys.map(k => body[k])));
      return send(res, 200, tableFn ? r.rows : r.rows[0].v === undefined ? null : r.rows[0].v);
    }
    const st = p.match(/^\/storage\/v1\/object\/(authenticated\/)?avatars\/(.+)$/);
    if (st) {
      if (!uid) return send(res, 400, { statusCode: '403', error: 'Unauthorized', message: 'Invalid JWT' });
      const name = decodeURIComponent(st[2]);
      if (req.method === 'POST') {
        try {
          const r = await as(uid, () => db.query(`insert into storage.objects (bucket_id,name,data) values ('avatars',$1,$2) on conflict (bucket_id,name) do update set data=excluded.data returning name`, [name, buf]));
          if (!r.rows.length) throw new Error('rls');
          return send(res, 200, { Key: 'avatars/' + name });
        } catch (e) { return send(res, 400, { statusCode: '403', error: 'Unauthorized', message: 'new row violates row-level security policy' }); }
      }
      if (req.method === 'DELETE') {
        const d = await as(uid, () => db.query(`delete from storage.objects where bucket_id='avatars' and name=$1 returning name`, [name]));
        return d.rows.length ? send(res, 200, { message: 'Successfully deleted' }) : send(res, 400, { statusCode: '404', error: 'not_found', message: 'Object not found' });
      }
      const r = await as(uid, () => db.query(`select data from storage.objects where bucket_id='avatars' and name=$1`, [name]));
      if (!r.rows.length) return send(res, 400, { statusCode: '404', error: 'not_found', message: 'Object not found' });
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Access-Control-Allow-Origin': '*' });
      return res.end(Buffer.from(r.rows[0].data));
    }
    const m = p.match(/^\/rest\/v1\/(workouts|splits|settings|profiles|friendships|messages|conversations|conversation_members|blocks|reports)$/);
    if (m) {
      if (bearer && !uid) return send(res, 401, { code: 'PGRST301', message: 'JWT expired' });
      const t = m[1];
      if (req.method === 'GET') {
        const sel = url.searchParams.get('select').split(',').map(c => `"${c}"`).join(',');
        const where = [], args = [];
        filters(url, where, args);
        const ord = (url.searchParams.get('order') || '').split(',').filter(Boolean).map(o => { const [c, d] = o.split('.'); return `"${c}" ${d === 'desc' ? 'desc' : 'asc'}`; }).join(',');
        const sql = `select ${sel} from public.${t}${where.length ? ' where ' + where.join(' and ') : ''}${ord ? ' order by ' + ord : ''} limit ${+url.searchParams.get('limit') || 1000} offset ${+url.searchParams.get('offset') || 0}`;
        const rows = (await as(uid, () => db.query(sql, args))).rows.map(dates);
        return send(res, 200, rows);
      }
      if (req.method === 'PATCH' || req.method === 'DELETE') {
        const where = [], args = []; filters(url, where, args);
        if (!where.length) return send(res, 400, { message: 'needs a filter' });
        let sql;
        if (req.method === 'PATCH') {
          const ks = Object.keys(body), n0 = args.length;
          ks.forEach(k => args.push(body[k]));
          sql = `update public.${t} set ${ks.map((k, i) => `"${k}" = $${n0 + i + 1}`).join(',')} where ${where.join(' and ')} returning *`;
        } else sql = `delete from public.${t} where ${where.join(' and ')} returning *`;
        const r = await as(uid, () => db.query(sql, args));
        const rep = (req.headers.prefer || '').includes('return=representation');
        return send(res, rep ? 200 : 204, rep ? r.rows.map(dates) : undefined);
      }
      if (req.method === 'POST' && !['workouts', 'splits', 'settings'].includes(t)) {
        const rows = Array.isArray(body) ? body : [body], pref = req.headers.prefer || '';
        const rep = pref.includes('return=representation'), ign = pref.includes('resolution=ignore-duplicates');
        const out = await as(uid, async () => { const o = []; for (const r of rows) { const ks = Object.keys(r);
          o.push(...(await db.query(`insert into public.${t} (${ks.map(k => `"${k}"`).join(',')}) values (${ks.map((k, i) => '$' + (i + 1)).join(',')})${ign ? ' on conflict do nothing' : ''}${rep ? ' returning *' : ''}`, ks.map(k => r[k]))).rows); } return o; });
        return send(res, 201, rep ? out.map(dates) : undefined);
      }
      if (req.method === 'POST') {
        await as(uid, async () => { for (const r of body) await db.query(`insert into public.${t} (user_id,id,data,deleted,updated_at) values ($1,$2,$3,$4,$5)
          on conflict (user_id,id) do update set data=excluded.data, deleted=excluded.deleted, updated_at=excluded.updated_at`, [r.user_id, r.id, JSON.stringify(r.data), r.deleted, r.updated_at]); });
        return send(res, 201);
      }
    }
    send(res, 404, { msg: 'not found ' + p });
  } catch (e) { const rls = /row-level security|permission denied/.test(e.message); send(res, rls ? 403 : 400, { code: rls ? '42501' : e.code || 'P0001', message: e.message }); }
}).listen(+process.env.PORT || 54321, () => console.log('mock supabase on', +process.env.PORT || 54321));
server.on('upgrade', (req, sock) => {
  if (!req.url.startsWith('/realtime/v1/websocket') || offline || rtOff) return sock.destroy();
  const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  const ws = { sock, uid: null, joined: false, topic: '' }; sockets.add(ws);
  let buf = Buffer.alloc(0);
  sock.on('data', d => {
    buf = Buffer.concat([buf, d]);
    while (buf.length >= 2) {
      const op = buf[0] & 15; let len = buf[1] & 127, o = 2;
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); o = 4; } else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); o = 10; }
      const masked = buf[1] & 128; if (buf.length < o + (masked ? 4 : 0) + len) return;
      const mask = masked ? buf.subarray(o, o + 4) : null; o += masked ? 4 : 0;
      const pl = Buffer.from(buf.subarray(o, o + len)); if (mask) for (let i = 0; i < pl.length; i++) pl[i] ^= mask[i & 3];
      buf = buf.subarray(o + len);
      if (op === 8) { sock.end(); return; }
      if (op === 9) { sock.write(Buffer.concat([Buffer.from([0x8a, pl.length]), pl])); continue; }
      if (op === 1) { try { wsMessage(ws, JSON.parse(pl.toString())); } catch {} }
    }
  });
  const bye = () => sockets.delete(ws); sock.on('close', bye); sock.on('error', bye);
});
