// FORMA reminders: one Edge Function for registering a phone, changing its
// reminder settings, sending a test, and the 15-minute scheduled run.
// Secrets (VAPID keys) come from Supabase function secrets, never from GitHub.
import webpush from 'npm:web-push@3.6.7';
import { createClient } from 'npm:@supabase/supabase-js@2';
import { plan, testMsg, type Msg } from './plan.ts';

const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
webpush.setVapidDetails(Deno.env.get('VAPID_SUBJECT')!, Deno.env.get('VAPID_PUBLIC_KEY')!, Deno.env.get('VAPID_PRIVATE_KEY')!);

const ORIGINS = ['https://joeymarasco0526-ux.github.io', 'http://localhost:8765'];
const PUSH_HOSTS = ['web.push.apple.com', 'fcm.googleapis.com', 'updates.push.services.mozilla.com', 'notify.windows.com'];

const cors = (req: Request) => {
  const o = req.headers.get('origin') || '';
  return { 'Access-Control-Allow-Origin': ORIGINS.includes(o) ? o : ORIGINS[0], 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'content-type', 'Vary': 'Origin' };
};
const reply = (req: Request, status: number, data: unknown) => new Response(JSON.stringify(data), { status, headers: { ...cors(req), 'Content-Type': 'application/json' } });

const sha = async (s: string) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))).map(b => b.toString(16).padStart(2, '0')).join('');
const okSub = (s: any) => { try { const u = new URL(s.endpoint); return u.protocol === 'https:' && PUSH_HOSTS.some(h => u.hostname === h || u.hostname.endsWith('.' + h)) && s.keys?.p256dh && s.keys?.auth; } catch { return false; } };
const cleanSettings = (s: any) => ({
  days: Array.isArray(s?.days) ? s.days.filter((d: any) => Number.isInteger(d) && d >= 0 && d <= 6).slice(0, 7) : [],
  time: /^\d{2}:\d{2}$/.test(s?.time) ? s.time : '17:00',
  comeback: Math.max(0, Math.min(30, parseInt(s?.comeback) || 0)),
  backup: !!s?.backup,
});
const str = (v: any, n: number) => typeof v === 'string' ? v.slice(0, n) : undefined;
const cleanState = (s: any) => ({ next: str(s?.next, 40), split: str(s?.split, 60), last: str(s?.last, 10), backup: str(s?.backup, 10) });

async function send(row: any, msg: Msg) {
  try {
    await webpush.sendNotification(row.subscription, JSON.stringify(msg), { TTL: 6 * 3600, urgency: 'normal' });
    return 'ok';
  } catch (e: any) {
    if (e?.statusCode === 404 || e?.statusCode === 410) { await db.from('push_devices').delete().eq('id', row.id); return 'gone'; }
    console.error('push failed', row.id, e?.statusCode, e?.body);
    return 'error';
  }
}

async function auth(id: string, secret: string) {
  const { data } = await db.from('push_devices').select('*').eq('id', id).maybeSingle();
  if (!data || data.secret_hash !== await sha(secret)) return null;
  return data;
}

Deno.serve(async req => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: cors(req) });
  if (req.method !== 'POST') return reply(req, 405, { error: 'POST only' });
  const raw = await req.text();
  if (raw.length > 8000) return reply(req, 413, { error: 'too large' });
  let b: any; try { b = JSON.parse(raw); } catch { return reply(req, 400, { error: 'bad json' }); }

  // Scheduled run (pg_cron, every 15 minutes). Safe to call more often:
  // each reminder is sent at most once per day.
  if (b.action === 'cron') {
    const { data: rows } = await db.from('push_devices').select('*');
    let sent = 0;
    for (const row of rows || []) {
      const due = plan(row.settings, row.state, row.last_sent || {}, row.tz, new Date());
      for (const d of due) {
        const r = await send(row, d.msg);
        if (r === 'gone') break;
        row.last_sent = { ...(row.last_sent || {}), ...d.set };
        await db.from('push_devices').update({ last_sent: row.last_sent }).eq('id', row.id);
        if (r === 'ok') sent++;
      }
    }
    return reply(req, 200, { devices: rows?.length || 0, sent });
  }

  const id = str(b.id, 64), secret = str(b.secret, 128);
  if (!id || !secret || secret.length < 20) return reply(req, 400, { error: 'missing id' });

  if (b.action === 'register') {
    if (!okSub(b.sub)) return reply(req, 400, { error: 'bad subscription' });
    const { data: cur } = await db.from('push_devices').select('secret_hash').eq('id', id).maybeSingle();
    const h = await sha(secret);
    if (cur && cur.secret_hash !== h) return reply(req, 403, { error: 'forbidden' });
    const { error } = await db.from('push_devices').upsert({ id, secret_hash: h, subscription: b.sub, tz: str(b.tz, 64) || 'UTC', settings: cleanSettings(b.settings), state: cleanState(b.state), updated_at: new Date().toISOString() });
    return error ? reply(req, 500, { error: 'save failed' }) : reply(req, 200, { ok: true });
  }

  const row = await auth(id, secret);
  if (!row) return reply(req, 404, { error: 'not registered' });

  if (b.action === 'update') {
    const patch: any = { updated_at: new Date().toISOString() };
    if (b.settings) patch.settings = cleanSettings(b.settings);
    if (b.state) patch.state = cleanState(b.state);
    if (b.tz) patch.tz = str(b.tz, 64);
    if (b.sub && okSub(b.sub)) patch.subscription = b.sub;
    await db.from('push_devices').update(patch).eq('id', id);
    return reply(req, 200, { ok: true });
  }
  if (b.action === 'test') {
    const r = await send(row, testMsg(row.state || {}));
    return reply(req, r === 'ok' ? 200 : 502, { result: r });
  }
  if (b.action === 'unregister') {
    await db.from('push_devices').delete().eq('id', id);
    return reply(req, 200, { ok: true });
  }
  return reply(req, 400, { error: 'unknown action' });
});
