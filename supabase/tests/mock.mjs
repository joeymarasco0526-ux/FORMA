// Local stand-in for Supabase (auth + the REST calls FORMA makes), backed by
// PGlite running the real migration so Row Level Security is the real thing.
import { PGlite } from '@electric-sql/pglite';
import http from 'http'; import fs from 'fs'; import crypto from 'crypto';
const db = new PGlite();
await db.exec(`create role anon nologin; create role authenticated nologin;
create schema auth; grant usage on schema auth, public to anon, authenticated;
create table auth.users (id uuid primary key, email text unique, raw_user_meta_data jsonb);
create function auth.uid() returns uuid language sql stable as $$
  select nullif(coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub', ''), '')::uuid $$;
grant execute on function auth.uid() to anon, authenticated;
alter default privileges in schema public grant all on tables to anon, authenticated;
alter default privileges in schema public grant all on functions to anon, authenticated;`);
await db.exec(fs.readFileSync(process.argv[2], 'utf8'));
const CONFIRM = process.env.CONFIRM === '1';
const pw = new Map(), toks = new Map(), refresh = new Map(), confirmed = new Set();
let offline = false;
const session = (u) => {
  const at = 'at-' + crypto.randomUUID(), rt = 'rt-' + crypto.randomUUID();
  toks.set(at, { uid: u.id, exp: Date.now() + (+process.env.TTL || 3600) * 1000 }); refresh.set(rt, u.id);
  return { access_token: at, refresh_token: rt, token_type: 'bearer', expires_in: +process.env.TTL || 3600, expires_at: Math.floor(Date.now() / 1000) + (+process.env.TTL || 3600), user: u };
};
const userRow = async id => { const r = (await db.query('select id,email,raw_user_meta_data from auth.users where id=$1', [id])).rows[0]; return r && { id: r.id, email: r.email, user_metadata: r.raw_user_meta_data }; };
async function as(uid, fn) {
  await db.exec('begin'); await db.exec(uid ? 'set local role authenticated' : 'set local role anon');
  if (uid) await db.query(`select set_config('request.jwt.claims',$1,true)`, [JSON.stringify({ sub: uid })]);
  try { const r = await fn(); await db.exec('commit'); return r; } catch (e) { await db.exec('rollback'); throw e; }
}
const send = (res, st, body) => { res.writeHead(st, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'apikey, authorization, content-type, prefer', 'Access-Control-Allow-Methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS' }); res.end(body === undefined ? '' : JSON.stringify(body)); };
const log = [];
http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x'); let raw = ''; for await (const c of req) raw += c;
  const body = raw ? JSON.parse(raw) : {}; const p = url.pathname;
  if (req.method === 'OPTIONS') return send(res, 204);
  if (p.startsWith('/debug/')) {
    if (p === '/debug/offline') { offline = url.searchParams.get('v') === '1'; return send(res, 200, { offline }); }
    if (p === '/debug/log') return send(res, 200, log.slice(-40));
    if (p === '/debug/rows') return send(res, 200, (await db.query(`select 'workouts' t, u.email, w.id, w.deleted, w.updated_at, w.data from public.workouts w join auth.users u on u.id=w.user_id
      union all select 'splits', u.email, s.id, s.deleted, s.updated_at, s.data from public.splits s join auth.users u on u.id=s.user_id
      union all select 'settings', u.email, s.id, s.deleted, s.updated_at, s.data from public.settings s join auth.users u on u.id=s.user_id order by 1,2,3`)).rows);
    if (p === '/debug/profiles') return send(res, 200, (await db.query('select p.username, u.email from public.profiles p join auth.users u on u.id=p.id')).rows);
    if (p === '/debug/expire') { for (const v of toks.values()) v.exp = 0; return send(res, 200, {}); }
  }
  if (offline) { req.socket.destroy(); return; }
  log.push(req.method + ' ' + p + url.search.slice(0, 80));
  const bearer = (req.headers.authorization || '').replace(/^Bearer /, ''); const tk = toks.get(bearer);
  const uid = tk && tk.exp > Date.now() ? tk.uid : null;
  try {
    if (p === '/auth/v1/signup') {
      const u = (body.data || {}).username;
      if ((await db.query('select 1 from auth.users where email=$1', [body.email])).rows.length) return send(res, 422, { code: 422, error_code: 'user_already_exists', msg: 'User already registered' });
      if ((body.password || '').length < 6) return send(res, 422, { error_code: 'weak_password', msg: 'Password should be at least 6 characters.' });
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
      return send(res, 200, session(await userRow(r.id)));
    }
    if (p === '/auth/v1/token' && url.searchParams.get('grant_type') === 'refresh_token') {
      const id = refresh.get(body.refresh_token); if (!id) return send(res, 400, { error_code: 'refresh_token_not_found', msg: 'Invalid Refresh Token' });
      refresh.delete(body.refresh_token); return send(res, 200, session(await userRow(id)));
    }
    if (p === '/auth/v1/user') { if (!uid) return send(res, 401, { msg: 'bad jwt' }); if (req.method === 'PUT') { const u = await userRow(uid); pw.set(u.email, body.password); } return send(res, 200, await userRow(uid)); }
    if (p === '/auth/v1/logout') { toks.delete(bearer); return send(res, 204); }
    if (p === '/auth/v1/recover') return send(res, 200, {});
    if (p === '/rest/v1/rpc/username_available') return send(res, 200, (await as(uid, () => db.query('select public.username_available($1) a', [body.name]))).rows[0].a);
    const m = p.match(/^\/rest\/v1\/(workouts|splits|settings|profiles)$/);
    if (m) {
      if (bearer && !uid) return send(res, 401, { code: 'PGRST301', message: 'JWT expired' });
      const t = m[1];
      if (req.method === 'GET') {
        const sel = url.searchParams.get('select').split(',').map(c => `"${c}"`).join(',');
        const where = [], args = [];
        for (const [k, v] of url.searchParams) { const mm = v.match(/^(gt|eq)\.(.*)$/); if (mm && k !== 'select') { args.push(mm[2]); where.push(`"${k}" ${mm[1] === 'gt' ? '>' : '='} $${args.length}`); } }
        const ord = (url.searchParams.get('order') || '').split(',').filter(Boolean).map(o => { const [c, d] = o.split('.'); return `"${c}" ${d === 'desc' ? 'desc' : 'asc'}`; }).join(',');
        const sql = `select ${sel} from public.${t}${where.length ? ' where ' + where.join(' and ') : ''}${ord ? ' order by ' + ord : ''} limit ${+url.searchParams.get('limit') || 1000} offset ${+url.searchParams.get('offset') || 0}`;
        const rows = (await as(uid, () => db.query(sql, args))).rows.map(r => { for (const k in r) if (r[k] instanceof Date) r[k] = r[k].toISOString().replace('Z', '+00:00'); return r; });
        return send(res, 200, rows);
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
