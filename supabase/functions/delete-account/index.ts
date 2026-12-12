// FORMA: delete my account.
// Runs on Supabase's servers. The service role key comes from the function's
// own environment and never appears in the app or in GitHub.
// 1. Who is asking? (their login token)  2. Is it really them? (their password)
// 3. Remove their photo from Storage.  4. Erase their rows (delete_account_data).
// 5. Delete their login.
import { createClient } from 'npm:@supabase/supabase-js@2';

const URL_ = Deno.env.get('SUPABASE_URL')!;
const SERVICE = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const admin = createClient(URL_, SERVICE, { auth: { persistSession: false, autoRefreshToken: false } });

const ORIGINS = ['https://joeymarasco0526-ux.github.io', 'http://localhost:8765'];
const cors = (req: Request) => {
  const o = req.headers.get('origin') || '';
  return {
    'Access-Control-Allow-Origin': ORIGINS.includes(o) ? o : ORIGINS[0],
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info',
    'Vary': 'Origin',
  };
};
const reply = (req: Request, status: number, data: unknown) =>
  new Response(JSON.stringify(data), { status, headers: { ...cors(req), 'Content-Type': 'application/json' } });

Deno.serve(async req => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: cors(req) });
  if (req.method !== 'POST') return reply(req, 405, { error: 'post_only' });

  const token = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  if (!token) return reply(req, 401, { error: 'not_signed_in' });
  const { data: who, error: whoErr } = await admin.auth.getUser(token);
  const user = who?.user;
  if (whoErr || !user || !user.email) return reply(req, 401, { error: 'not_signed_in' });

  let b: any = {};
  try { b = JSON.parse((await req.text()).slice(0, 2000)); } catch { return reply(req, 400, { error: 'bad_request' }); }
  if (b.confirm !== 'DELETE') return reply(req, 400, { error: 'type_delete' });
  if (typeof b.password !== 'string' || !b.password) return reply(req, 400, { error: 'password_required' });

  // Check the password by logging in once; that extra session is closed straight away.
  const check = await fetch(`${URL_}/auth/v1/token?grant_type=password`, {
    method: 'POST', headers: { apikey: SERVICE, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: user.email, password: b.password }),
  });
  const ck = await check.json().catch(() => ({}));
  if (!check.ok || ck.user?.id !== user.id) return reply(req, check.status === 429 ? 429 : 403, { error: check.status === 429 ? 'too_many_tries' : 'wrong_password' });
  fetch(`${URL_}/auth/v1/logout`, { method: 'POST', headers: { apikey: SERVICE, Authorization: `Bearer ${ck.access_token}` } }).catch(() => {});

  const uid = user.id;
  // Photo(s): everything in the avatars bucket under my folder.
  const { data: files } = await admin.storage.from('avatars').list(uid, { limit: 100 });
  if (files?.length) {
    const { error } = await admin.storage.from('avatars').remove(files.map(f => `${uid}/${f.name}`));
    if (error) { console.error('photo removal failed', error.message); return reply(req, 500, { error: 'photo' }); }
  }
  const { error: dataErr } = await admin.rpc('delete_account_data', { uid });
  if (dataErr) { console.error('data removal failed', dataErr.message); return reply(req, 500, { error: 'data' }); }
  const { error: userErr } = await admin.auth.admin.deleteUser(uid);
  if (userErr) { console.error('login removal failed', userErr.message); return reply(req, 500, { error: 'login' }); }
  return reply(req, 200, { ok: true });
});
