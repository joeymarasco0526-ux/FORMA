// Local stand-in for Supabase (auth + the REST calls FORMA makes), backed by
// PGlite running the real migration so Row Level Security is the real thing.
import { PGlite } from '@electric-sql/pglite';
import http from 'http'; import crypto from 'crypto';
import { STUB, migrations } from './setup.mjs';
const db = new PGlite();
await db.exec(STUB);
for (const m of migrations()) await db.exec(m);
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
async function as(uid, fn) {
  await db.exec('begin'); await db.exec(uid ? 'set local role authenticated' : 'set local role anon');
  if (uid) await db.query(`select set_config('request.jwt.claims',$1,true)`, [JSON.stringify({ sub: uid })]);
  try { const r = await fn(); await db.exec('commit'); return r; } catch (e) { await db.exec('rollback'); throw e; }
}
const send = (res, st, body) => { res.writeHead(st, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'apikey, authorization, content-type, prefer, x-upsert, cache-control', 'Access-Control-Allow-Methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS' }); res.end(body === undefined ? '' : JSON.stringify(body)); };
const log = [];
function filters(url, where, args) {
  for (const [k, v] of url.searchParams) {
    if (['select', 'order', 'limit', 'offset', 'on_conflict'].includes(k)) continue;
    let mm = v.match(/^gt\.(.*)$/);
    if (mm) { args.push(mm[1]); where.push(`"${k}" > $${args.length}`); continue; }
    mm = v.match(/^eq\.(.*)$/);
    if (mm) { args.push(mm[1]); where.push(`"${k}"::text = $${args.length}`); continue; }
    mm = v.match(/^in\.\((.*)\)$/);
    if (mm) { args.push(mm[1].split(',')); where.push(`"${k}"::text = any($${args.length}::text[])`); }
  }
}
http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x'); const chunks = []; for await (const c of req) chunks.push(c);
  const buf = Buffer.concat(chunks); const p = url.pathname;
  let body = {}; if (!p.startsWith('/storage/') && buf.length) body = JSON.parse(buf.toString());
  if (req.method === 'OPTIONS') return send(res, 204);
  if (p.startsWith('/debug/')) {
    if (p === '/debug/offline') { offline = url.searchParams.get('v') === '1'; return send(res, 200, { offline }); }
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
    if (p === '/debug/confirm') { const r = (await db.query('select id from auth.users where email=$1', [url.searchParams.get('email')])).rows[0]; if (r) confirmed.add(r.id); return send(res, 200, { ok: !!r }); }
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
    if (p === '/auth/v1/user') { if (!uid) return send(res, 401, { msg: 'bad jwt' }); if (req.method === 'PUT') { if ((body.password || '').length < MIN_PW) return send(res, 422, { error_code: 'weak_password', msg: 'Password too short' }); const u = await userRow(uid); pw.set(u.email, body.password); } return send(res, 200, await userRow(uid)); }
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
    if (bearer && !uid && p.startsWith('/rest/')) return send(res, 401, { code: 'PGRST301', message: 'JWT expired' });
    const rpc = p.match(/^\/rest\/v1\/rpc\/(\w+)$/);
    if (rpc) {
      const fn = rpc[1], keys = Object.keys(body);
      const call = `public.${fn}(${keys.map((k, i) => `${k} => $${i + 1}`).join(',')})`;
      const tableFn = fn === 'find_profile';
      const r = await as(uid, () => db.query(tableFn ? `select * from ${call}` : `select ${call} as v`, keys.map(k => body[k])));
      return send(res, 200, tableFn ? r.rows : r.rows[0].v);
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
    const m = p.match(/^\/rest\/v1\/(workouts|splits|settings|profiles|friendships)$/);
    if (m) {
      if (bearer && !uid) return send(res, 401, { code: 'PGRST301', message: 'JWT expired' });
      const t = m[1];
      if (req.method === 'GET') {
        const sel = url.searchParams.get('select').split(',').map(c => `"${c}"`).join(',');
        const where = [], args = [];
        filters(url, where, args);
        const ord = (url.searchParams.get('order') || '').split(',').filter(Boolean).map(o => { const [c, d] = o.split('.'); return `"${c}" ${d === 'desc' ? 'desc' : 'asc'}`; }).join(',');
        const sql = `select ${sel} from public.${t}${where.length ? ' where ' + where.join(' and ') : ''}${ord ? ' order by ' + ord : ''} limit ${+url.searchParams.get('limit') || 1000} offset ${+url.searchParams.get('offset') || 0}`;
        const rows = (await as(uid, () => db.query(sql, args))).rows.map(r => { for (const k in r) if (r[k] instanceof Date) r[k] = r[k].toISOString().replace('Z', '+00:00'); return r; });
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
        return send(res, rep ? 200 : 204, rep ? r.rows : undefined);
      }
      if (req.method === 'POST') {
        await as(uid, async () => { for (const r of body) await db.query(`insert into public.${t} (user_id,id,data,deleted,updated_at) values ($1,$2,$3,$4,$5)
          on conflict (user_id,id) do update set data=excluded.data, deleted=excluded.deleted, updated_at=excluded.updated_at`, [r.user_id, r.id, JSON.stringify(r.data), r.deleted, r.updated_at]); });
        return send(res, 201);
      }
    }
    send(res, 404, { msg: 'not found ' + p });
  } catch (e) { send(res, 403, { code: '42501', message: e.message }); }
}).listen(+process.env.PORT || 54321, () => console.log('mock supabase on', +process.env.PORT || 54321));
