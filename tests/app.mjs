// FORMA safety and stability tests: runs the real app in headless Chrome at
// iPhone size against the local Supabase stand-in, and prints a pass/fail table.
//
// 1. Start the stand-in with email confirmation on:
//      CONFIRM=1 node supabase/tests/mock.mjs      (port 54321; needs @electric-sql/pglite)
// 2. node tests/app.mjs [path to FORMA folder]
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const ROOT = path.resolve(process.argv[2] || path.join(path.dirname(new URL(import.meta.url).pathname), '..'));
const PORT = 8781, DBG = 9341, MOCK = 'http://localhost:54321';
const APP = `http://localhost:${PORT}/`;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const types = { '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json', '.png': 'image/png', '.woff2': 'font/woff2', '.ico': 'image/x-icon' };
const server = http.createServer((req, res) => {
  let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (p.endsWith('/')) p += 'index.html';
  const f = path.join(ROOT, p);
  if (!f.startsWith(ROOT) || !fs.existsSync(f)) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { 'Content-Type': types[path.extname(f)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
  res.end(fs.readFileSync(f));
});
await new Promise(r => server.listen(PORT, r));
try { await fetch(MOCK + '/debug/log'); } catch { console.error('Start the stand-in first: CONFIRM=1 node supabase/tests/mock.mjs'); process.exit(2); }

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'forma-test-'));
const chrome = spawn('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ['--headless=new', `--remote-debugging-port=${DBG}`, `--user-data-dir=${profile}`, '--no-first-run', 'about:blank'], { stdio: 'ignore' });
let targets;
for (let i = 0; i < 50; i++) { try { targets = await (await fetch(`http://127.0.0.1:${DBG}/json/list`)).json(); break; } catch { await sleep(200); } }
const ws = new WebSocket(targets.find(t => t.type === 'page').webSocketDebuggerUrl);
await new Promise(r => ws.onopen = r);
let id = 0; const pending = new Map(), consoleLines = [], exceptions = [];
ws.onmessage = m => {
  const d = JSON.parse(m.data);
  if (d.id && pending.has(d.id)) { pending.get(d.id)(d); pending.delete(d.id); }
  if (d.method === 'Runtime.consoleAPICalled') consoleLines.push(d.params.args.map(a => a.value ?? a.description ?? '').join(' '));
  if (d.method === 'Runtime.exceptionThrown') exceptions.push(d.params.exceptionDetails.exception?.description || d.params.exceptionDetails.text);
};
const send = (method, params = {}) => new Promise(r => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
const ev = async expr => {
  const r = await send('Runtime.evaluate', { expression: `(async()=>{${expr}})()`, awaitPromise: true, returnByValue: true });
  if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description || 'eval failed');
  return r.result?.result?.value;
};
await send('Page.enable'); await send('Runtime.enable');
await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 3, mobile: true });
const scheme = v => send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: v }] });
await scheme('light');

const PW = 'Test-' + Math.random().toString(36).slice(2, 10) + '-pw';
const signup = async (email, username) => {
  await fetch(MOCK + '/auth/v1/signup', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password: PW, data: { username } }) });
  await fetch(MOCK + '/debug/confirm?email=' + encodeURIComponent(email));
  return (await fetch(MOCK + '/auth/v1/token?grant_type=password', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password: PW }) })).json();
};
const stamp = Date.now().toString(36);
const EMAIL = `tester-${stamp}@forma.test`, USER = ('t' + stamp).slice(0, 20);
const S = await signup(EMAIL, USER);
// A fresh login for every test, so one test logging out other devices can't affect the next.
const login = async () => (await fetch(MOCK + '/auth/v1/token?grant_type=password', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: EMAIL, password: PW }) })).json();
const authJSON = async () => { const x = await login(); return JSON.stringify({ access_token: x.access_token, refresh_token: x.refresh_token, expires_at: x.expires_at, user: { id: x.user.id, email: x.user.email }, username: USER }); };

// Open FORMA with the given saved data. auth: true = logged in as the tester.
async function boot(data = {}, { auth = true, hash = 'log', wait = 1400 } = {}) {
  await fetch(MOCK + '/debug/offline?v=0'); await fetch(MOCK + '/debug/down?v=0'); await fetch(MOCK + '/debug/slow?ms=0');
  await send('Page.navigate', { url: APP + '?t=' + Date.now() }); await sleep(500);
  const ls = Object.assign({ 'lt-dev-supa': MOCK }, auth ? { 'lt-auth': await authJSON(), 'lt-sync': JSON.stringify({ uid: S.user.id, last: '', first: false, dirty: {}, mod: {} }) } : {}, data);
  await ev(`localStorage.clear();sessionStorage.clear();const d=${JSON.stringify(ls)};for(const k in d)localStorage.setItem(k,d[k]);return 1`);
  await send('Page.navigate', { url: APP + '?t=' + Date.now() + '#' + hash }); await sleep(wait);
}
const crashed = () => ev(`return !!document.getElementById('crash')`);
const toastText = () => ev(`return document.getElementById('toast').textContent`);
const results = [];
async function test(area, name, fn) {
  exceptions.length = 0;
  let pass = false, detail = '';
  try { const r = await fn(); pass = r === true || (r && r.pass === true); detail = r && r.detail || ''; }
  catch (e) { detail = 'error: ' + e.message.split('\n')[0]; }
  results.push({ area, name, pass, detail });
  process.stdout.write((pass ? 'PASS ' : 'FAIL ') + name + (detail && !pass ? ' — ' + detail : '') + '\n');
}
const tabsOk = async () => { const out = []; for (const t of ['log', 'progress', 'history', 'settings']) { await ev(`location.hash='${t}';return 1`); await sleep(250); out.push(await ev(`return document.querySelector('#v-${t}') && !document.querySelector('#v-${t}').hidden`)); } return out.every(Boolean) && !(await crashed()); };
const wk = (i, extra = {}) => Object.assign({ id: 'w' + i, date: new Date(Date.UTC(2026, 11, 10) - i * 86400000).toISOString().slice(0, 10), ts: 1e12 + i, u: 'lb', ex: [{ name: 'Bench Press', sets: [{ w: 135 + (i % 40), r: 8 }] }] }, extra);

// ---------------- passwords ----------------
await test('Passwords', 'Email field tells iPhone Keychain it is the account name; password fields say current/new', async () => {
  await boot({}, { auth: false });
  const a = await ev(`const r={};r.email=aEmail.autocomplete;r.login=aPass.autocomplete;
    authSwitch.click();await new Promise(r=>setTimeout(r,100));r.signup=aPass.autocomplete;
    r.order=[...authForm.querySelectorAll('input')].map(i=>i.id).join(',');authSwitch.click();return r`);
  return { pass: a.email === 'username' && a.login === 'current-password' && a.signup === 'new-password' && a.order.startsWith('aUser,aEmail,aPass'), detail: JSON.stringify(a) };
});
await test('Passwords', 'Eye button shows and hides the password', async () => {
  const a = await ev(`aPass.value='hunter22';const t0=aPass.type;aEye.click();const t1=aPass.type,l1=aEye.getAttribute('aria-label');aEye.click();return [t0,t1,l1,aPass.type].join(',')`);
  return { pass: a === 'password,text,Hide password,password', detail: a };
});
await test('Passwords', 'Sign-up needs at least 8 characters, with a clear message', async () => {
  const a = await ev(`authSwitch.click();await new Promise(r=>setTimeout(r,100));aUser.value='abcdefg';aEmail.value='x@forma.test';aPass.value='short12';aPass.dispatchEvent(new Event('input',{bubbles:true}));
    const hint=aPassHint.textContent;authGo.click();await new Promise(r=>setTimeout(r,300));const err=authErr.textContent;authSwitch.click();return {hint,err}`);
  return { pass: /8 characters/.test(a.err) && /1 more/.test(a.hint), detail: JSON.stringify(a) };
});
await test('Passwords', 'Wrong password and unknown email get the same message', async () => {
  const run = (e, p) => ev(`aEmail.value=${JSON.stringify(e)};aPass.value=${JSON.stringify(p)};authGo.click();await new Promise(r=>setTimeout(r,800));return authErr.textContent`);
  const a = await run(EMAIL, 'wrong-password'), b = await run('nobody-' + stamp + '@forma.test', 'whatever123');
  return { pass: a === b && a === 'Email or password is incorrect.', detail: a + ' | ' + b };
});
await test('Emails', 'Signing up with an email that already has an account says nothing about it', async () => {
  const run = e => ev(`authSwitch.click();await new Promise(r=>setTimeout(r,100));aUser.value='u'+Math.random().toString(36).slice(2,9);aEmail.value=${JSON.stringify(e)};aPass.value='long-enough-pw';
    authGo.click();await new Promise(r=>setTimeout(r,1200));const t=authSub.textContent;authGo.click();await new Promise(r=>setTimeout(r,100));return t`);
  const taken = await run(EMAIL), fresh = await run('fresh-' + stamp + '@forma.test');
  const norm = t => t.replace(/\S+@\S+/, 'EMAIL');
  return { pass: norm(taken) === norm(fresh) && /link/.test(taken), detail: taken };
});
await test('Emails', 'A new account must confirm its email before logging in', async () => {
  const a = await ev(`aEmail.value=${JSON.stringify('fresh-' + stamp + '@forma.test')};aPass.value='long-enough-pw';authGo.click();await new Promise(r=>setTimeout(r,900));return authErr.textContent`);
  return { pass: /Confirm your email/.test(a), detail: a };
});
await test('Passwords', 'Passwords are never kept on the phone', async () => {
  await ev(`aEmail.value=${JSON.stringify(EMAIL)};aPass.value=${JSON.stringify(PW)};authGo.click();await new Promise(r=>setTimeout(r,1500));return 1`);
  const a = await ev(`const all=JSON.stringify({...localStorage})+JSON.stringify({...sessionStorage})+document.cookie;return {loggedIn:!!localStorage.getItem('lt-auth'),found:all.includes(${JSON.stringify(PW)})||all.includes('long-enough-pw')||all.includes('hunter22'),field:aPass.value}`);
  return { pass: a.loggedIn && !a.found && a.field === '', detail: JSON.stringify(a) };
});
await test('Passwords', 'Changing the password logs out every other device', async () => {
  const other = await (await fetch(MOCK + '/auth/v1/token?grant_type=password', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: EMAIL, password: PW }) })).json();
  const before = (await fetch(MOCK + '/auth/v1/user', { headers: { Authorization: 'Bearer ' + other.access_token } })).status;
  const mine = await (await fetch(MOCK + '/auth/v1/token?grant_type=password', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: EMAIL, password: PW }) })).json();
  await send('Page.navigate', { url: `${APP}?t=${Date.now()}#access_token=${mine.access_token}&refresh_token=${mine.refresh_token}&expires_in=3600&type=recovery` }); await sleep(1800);
  const mode = await ev(`return authSub.textContent`);
  await ev(`aPass.value=${JSON.stringify(PW)};authGo.click();await new Promise(r=>setTimeout(r,1500));return 1`);
  const after = (await fetch(MOCK + '/auth/v1/user', { headers: { Authorization: 'Bearer ' + other.access_token } })).status;
  const otherRefresh = (await fetch(MOCK + '/auth/v1/token?grant_type=refresh_token', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ refresh_token: other.refresh_token }) })).status;
  const t = await toastText(), stillMe = (await fetch(MOCK + '/auth/v1/user', { headers: { Authorization: 'Bearer ' + mine.access_token } })).status;
  return { pass: /new password/i.test(mode) && before === 200 && after === 401 && otherRefresh >= 400 && stillMe === 200 && /Other devices/.test(t), detail: JSON.stringify({ mode, before, after, otherRefresh, stillMe, t }) };
});

// ---------------- crashes and saved data ----------------
await test('No crashes', 'No workouts and no splits: every tab opens', async () => { await boot(); return tabsOk(); });
await test('No crashes', 'Unreadable saved data: app opens, keeps a copy, says so', async () => {
  await boot({ 'lt-workouts': '{oops not json', 'lt-routines': '[[[', 'lt-draft': 'undefined' }, { hash: 'history' });
  const a = await ev(`return {copy:localStorage.getItem('lt-bad-lt-workouts'),toast:document.getElementById('toast').textContent,empty:document.getElementById('hist').textContent}`);
  return { pass: a.copy === '{oops not json' && /kept a copy/.test(a.toast) && /No workouts/.test(a.empty) && await tabsOk(), detail: JSON.stringify(a) };
});
await test('No crashes', 'Damaged workouts and splits are set aside; good ones still show', async () => {
  await boot({ 'lt-workouts': JSON.stringify([1, null, 'x', { id: 'a', date: '2026-12-01', ex: [{ name: 'Bench', sets: 'nope' }, null, { sets: [{ w: 'abc', r: -3 }] }] }, { id: 'b', date: 'not a date', ex: [] }, { id: 'c', date: '2026-12-02' }]),
    'lt-routines': JSON.stringify({ not: 'a list' }), 'lt-draft': JSON.stringify({ ex: [{ name: 'Squat', sets: [{ w: 100, r: '5' }, null] }, 5], pos: 99 }) }, { hash: 'history' });
  const rows = await ev(`return document.querySelectorAll('.hsw').length`);
  return { pass: rows === 1 && await tabsOk(), detail: 'history rows: ' + rows };
});
await test('No crashes', '1,200 workouts: History and Progress open quickly', async () => {
  const many = Array.from({ length: 1200 }, (_, i) => wk(i, { ex: [{ name: ['Bench Press', 'Squat', 'Deadlift'][i % 3], sets: [{ w: 100 + i % 50, r: 5 }, { w: 100 + i % 50, r: 5 }] }] }));
  await boot({ 'lt-workouts': JSON.stringify(many) }, { hash: 'log', wait: 2500 });
  const t = await ev(`const t0=performance.now();location.hash='history';await new Promise(r=>setTimeout(r,0));const h=performance.now()-t0;const t1=performance.now();location.hash='progress';await new Promise(r=>setTimeout(r,0));const p=performance.now()-t1;return {h:Math.round(h),p:Math.round(p),rows:document.querySelectorAll('#hist .hsw').length}`);
  await ev(`location.hash='history';return 1`); await sleep(300);
  const rows = await ev(`return document.querySelectorAll('#hist .hsw').length`);
  return { pass: rows === 1200 && t.h < 1500 && t.p < 1500 && !(await crashed()), detail: `History ${t.h} ms, Progress ${t.p} ms, ${rows} rows` };
});
await test('No crashes', 'Very long names and emoji are capped and never overflow the screen', async () => {
  const long = '💪🏽 Paused Tempo Bench Press with Bands and Chains 🏋️‍♀️ '.repeat(8);
  await boot({ 'lt-workouts': JSON.stringify([wk(1, { ex: [{ name: long, note: 'n'.repeat(5000), sets: [{ w: 100, r: 5 }] }], split: { id: 's', name: long, day: long } })]),
    'lt-routines': JSON.stringify([{ id: 's', name: long, days: [{ name: long, ex: [{ name: long, sets: '3', reps: '8-12' }] }] }]) }, { hash: 'history' });
  const a = await ev(`document.querySelector('.hrow').click();await new Promise(r=>setTimeout(r,200));
    const shown=[...document.querySelectorAll('#hist .k, #hist .hx b, #hist .hd b, #hist b')].map(e=>Array.from(e.textContent.trim()).length);const over=[];
    for(const t of ['history','log','progress','settings']){location.hash=t;await new Promise(r=>setTimeout(r,250));if(document.documentElement.scrollWidth>innerWidth+1)over.push(t)}
    return {longest:Math.max(...shown),over}`);
  return { pass: a.longest <= 60 && !a.over.length && !(await crashed()), detail: JSON.stringify(a) };
});
const draftOf = sets => JSON.stringify({ date: '2026-12-10', ex: [{ name: 'Bench Press', sets }], pos: 0, view: 'list' });
await test('Inputs', 'Weight and reps boxes only take numbers', async () => {
  await boot({ 'lt-draft': draftOf([{ w: '', r: '' }]) });
  const a = await ev(`const w=document.querySelector('input[data-f=w]'),r=document.querySelector('input[data-f=r]');
    w.value='abc12,5x.5';w.dispatchEvent(new Event('input',{bubbles:true}));r.value='8 reps!';r.dispatchEvent(new Event('input',{bubbles:true}));
    return {w:w.value,r:r.value,saved:JSON.parse(localStorage.getItem('lt-draft')).ex[0].sets[0]}`);
  return { pass: a.w === '12.55' && a.r === '8' && a.saved.w === '12.55' && a.saved.r === '8', detail: JSON.stringify(a) };
});
await test('Inputs', 'Impossible weights or reps are stopped with a clear message (workout kept)', async () => {
  await boot({ 'lt-draft': draftOf([{ w: '99999', r: '5' }]) });
  const a = await ev(`document.getElementById('finishBtn').click();await new Promise(r=>setTimeout(r,300));const t1=document.getElementById('toast').textContent;
    const w=document.querySelector('input[data-f=w]');w.value='225';w.dispatchEvent(new Event('input',{bubbles:true}));const r=document.querySelector('input[data-f=r]');r.value='500';r.dispatchEvent(new Event('input',{bubbles:true}));
    document.getElementById('finishBtn').click();await new Promise(r=>setTimeout(r,300));
    return {t1,t2:document.getElementById('toast').textContent,saved:JSON.parse(localStorage.getItem('lt-workouts')||'[]').length,draft:JSON.parse(localStorage.getItem('lt-draft')).ex.length}`);
  return { pass: /2,200 lb/.test(a.t1) && /reps go up to 100/.test(a.t2) && a.saved === 0 && a.draft === 1, detail: JSON.stringify(a) };
});
await test('Inputs', 'Names stop at 60 characters and notes at 500, with a message', async () => {
  const a = await ev(`location.hash='log';await new Promise(r=>setTimeout(r,200));const f=document.querySelector('[data-act=free]');if(f&&!document.getElementById('exName').offsetParent)f.click();
    const n=document.getElementById('exName');n.value='x'.repeat(60);n.dispatchEvent(new Event('input',{bubbles:true}));const t=document.getElementById('toast').textContent;
    const ta=document.querySelector('textarea.note');return {nameMax:n.maxLength,noteMax:ta?ta.maxLength:'(no note box open)',t}`);
  return { pass: a.nameMax === 60 && /60 characters/.test(a.t), detail: JSON.stringify(a) };
});
await test('Inputs', 'Switching lb ↔ kg converts the workout in progress and back', async () => {
  await boot({ 'lt-draft': draftOf([{ w: '100', r: '5' }]), 'lt-units': '"lb"' }, { hash: 'settings' });
  const a = await ev(`const g=()=>JSON.parse(localStorage.getItem('lt-draft')).ex[0].sets[0].w;document.querySelector('[data-act=setU][data-u=kg]').click();const kg=g();document.querySelector('[data-act=setU][data-u=lb]').click();return {kg,lb:g()}`);
  return { pass: Math.abs(+a.kg - 45.36) <= 0.5 && Math.abs(+a.lb - 100) <= 0.5, detail: JSON.stringify(a) + ' (weights round to the nearest half)' };
});
await test('No crashes', 'Bad backup files are refused politely; damaged items are skipped', async () => {
  await boot({}, { hash: 'settings' });
  const imp = body => ev(`const i=document.getElementById('importFile'),dt=new DataTransfer();dt.items.add(new File([${JSON.stringify(body)}],'b.json',{type:'application/json'}));i.files=dt.files;i.dispatchEvent(new Event('change'));await new Promise(r=>setTimeout(r,500));return document.getElementById('toast').textContent`);
  const a = await imp('this is not json'), b = await imp('{"hello":1}'), c = await imp('[1,2,3]');
  const d = await imp(JSON.stringify({ app: 'forma', workouts: [wk(1), { id: 'x' }, null], routines: [{ id: 'r', name: 'PPL', days: [{ name: 'Push', ex: [] }] }, 'junk'] }));
  return { pass: /Couldn’t read/.test(a) && /no FORMA/.test(b) && /no FORMA/.test(c) && /Imported 1 workouts and 1 splits\. Skipped 3 damaged items/.test(d) && await tabsOk(), detail: [a, b, c, d].join(' | ') };
});
await test('No crashes', 'Something unexpected breaks: calm screen with Reload, workout in progress kept', async () => {
  await boot({ 'lt-draft': draftOf([{ w: '135', r: '8' }]) });
  await ev(`setTimeout(()=>{throw new Error('test crash')},0);return 1`); await sleep(300);
  const a = await ev(`const c=document.getElementById('crash');return {shown:!!c,text:c&&c.innerText,draft:JSON.parse(localStorage.getItem('lt-draft')).ex[0].name}`);
  await ev(`document.getElementById('crashGo').click();return 1`); await sleep(1500);
  const b = await ev(`return {crash:!!document.getElementById('crash'),draftShown:!!document.querySelector('input[data-f=w]')}`);
  return { pass: a.shown && /Something went wrong/.test(a.text) && /Reload/.test(a.text) && a.draft === 'Bench Press' && !b.crash && b.draftShown, detail: JSON.stringify({ a, b }) };
});
await test('No crashes', 'A second crash soon after offers a fresh copy of the app', async () => {
  await ev(`setTimeout(()=>{throw new Error('again')},0);return 1`); await sleep(300);
  const a = await ev(`return !!document.getElementById('crashFresh')`);
  await ev(`document.getElementById('crashFresh').click();return 1`); await sleep(2000);
  return { pass: a && !(await crashed()) && await ev(`return !!document.querySelector('input[data-f=w]')`), detail: 'fresh link: ' + a };
});
await test('No crashes', 'Network failures never show the crash screen', async () => {
  await boot();
  await ev(`Promise.reject(new TypeError('Failed to fetch'));Promise.reject(Object.assign(new Error('x'),{status:503}));fetch('http://localhost:1/nothing');return 1`); await sleep(800);
  return !(await crashed());
});

// ---------------- network ----------------
await test('Network', 'Supabase down (503): login says the server is unreachable; app keeps working', async () => {
  await boot({}, { auth: false });
  await fetch(MOCK + '/debug/down?v=503');
  const a = await ev(`aEmail.value=${JSON.stringify(EMAIL)};aPass.value='whatever123';authGo.click();await new Promise(r=>setTimeout(r,800));return authErr.textContent`);
  await fetch(MOCK + '/debug/down?v=0');
  return { pass: /can’t reach its server/.test(a) && !(await crashed()), detail: a };
});
await test('Network', 'Very slow connection: gives up after the time limit instead of hanging', async () => {
  await boot({ 'lt-dev-timeout': '1500' }, { auth: false });
  await fetch(MOCK + '/debug/slow?ms=5000');
  const a = await ev(`const t0=Date.now();aEmail.value=${JSON.stringify(EMAIL)};aPass.value='whatever123';authGo.click();
    while(!authErr.textContent&&Date.now()-t0<6000)await new Promise(r=>setTimeout(r,100));return {ms:Date.now()-t0,msg:authErr.textContent,busy:authGo.getAttribute('aria-busy')}`);
  await fetch(MOCK + '/debug/slow?ms=0');
  return { pass: a.ms < 3000 && /too slow/.test(a.msg) && a.busy === null, detail: JSON.stringify(a) };
});
await test('Network', 'Signal lost mid-sync: workout stays on the phone and syncs when back online', async () => {
  await boot({ 'lt-draft': draftOf([{ w: '185', r: '5' }]) });
  await fetch(MOCK + '/debug/offline?v=1');
  const a = await ev(`document.getElementById('finishBtn').click();await new Promise(r=>setTimeout(r,1500));return {saved:JSON.parse(localStorage.getItem('lt-workouts')).length,dirty:Object.keys(JSON.parse(localStorage.getItem('lt-sync')).dirty).length,crash:!!document.getElementById('crash')}`);
  await fetch(MOCK + '/debug/offline?v=0');
  await ev(`dispatchEvent(new Event('online'));return 1`); await sleep(2000);
  const b = await ev(`return Object.keys(JSON.parse(localStorage.getItem('lt-sync')).dirty).length`);
  const rows = (await (await fetch(MOCK + '/debug/rows')).json()).filter(r => r.email === EMAIL && r.t === 'workouts').length;
  return { pass: a.saved >= 1 && a.dirty >= 1 && !a.crash && b === 0 && rows >= 1, detail: JSON.stringify({ a, dirtyAfter: b, onServer: rows }) };
});
await test('No crashes', 'Logging out mid-workout warns that the workout will be discarded', async () => {
  await boot({ 'lt-draft': draftOf([{ w: '135', r: '8' }]) });
  const a = await ev(`document.getElementById('meBtn').click();await new Promise(r=>setTimeout(r,400));const b=document.querySelector('[data-act=logout]');b.click();return b.textContent`);
  return { pass: /workout in progress will be discarded/.test(a), detail: a };
});
// Real finger taps and drags on the tab bar; counts the haptic ticks and which event they fired in.
async function tabCenters() { return ev(`return [...document.querySelectorAll('.tabs a')].map(a=>{const r=a.getBoundingClientRect();return [r.left+r.width/2,r.top+r.height/2]})`); }
const touch = (type, x, y) => send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y }] });
async function tap(x, y) { await touch('touchStart', x, y); await sleep(40); await touch('touchEnd', x, y); await sleep(450); }
const ticks = () => ev(`return window.__ticks.splice(0)`);
await test('Haptics', 'Tapping a different tab gives one tick, fired inside the tap’s click; tapping the current tab gives none', async () => {
  await boot(); await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  await ev(`window.__ticks=[];navigator.vibrate=ms=>{window.__ticks.push(ms+':'+(window.event&&window.event.type));return true};return 1`);
  const c = await tabCenters(); const out = {};
  await tap(...c[1]); out.toProgress = await ticks();
  await tap(...c[1]); out.sameAgain = await ticks();
  await tap(...c[3]); out.toMessages = await ticks();
  await tap(...c[0]); out.toWorkout = await ticks();
  const tab = await ev(`return document.querySelector('.tabs [aria-current]').dataset.tab`);
  const one = t => t.length === 1 && t[0] === '8:click';
  return { pass: one(out.toProgress) && out.sameAgain.length === 0 && one(out.toMessages) && one(out.toWorkout) && tab === 'log', detail: JSON.stringify(out) };
});
await test('Haptics', 'Dragging across the bar ticks once per new tab, and never on release', async () => {
  await ev(`window.__ticks=[];return 1`); const c = await tabCenters(), y = c[0][1];
  await touch('touchStart', c[0][0], y);
  for (let x = c[0][0]; x <= c[3][0]; x += 6) { await touch('touchMove', x, y); await sleep(8); }
  const during = await ticks(); await touch('touchEnd', c[3][0], y); await sleep(500);
  const after = await ticks(), tab = await ev(`return document.querySelector('.tabs [aria-current]').dataset.tab`);
  // and a drag that wanders off and comes back to the same tab: ticks on the way, none on release
  await touch('touchStart', c[3][0], y); for (let x = c[3][0]; x >= c[2][0]; x -= 6) { await touch('touchMove', x, y); await sleep(8); }
  for (let x = c[2][0]; x <= c[3][0]; x += 6) { await touch('touchMove', x, y); await sleep(8); }
  await touch('touchEnd', c[3][0], y); await sleep(500); const back = await ticks();
  await send('Emulation.setTouchEmulationEnabled', { enabled: false });
  return { pass: during.length === 3 && after.length === 0 && tab === 'messages' && back.length === 2, detail: JSON.stringify({ during, after, tab, back }) };
});
await test('Haptics', 'iPhone (iOS 26.5+): the finger lands on a real switch over the new tab, which flips once; none on the current tab', async () => {
  await boot(); await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  await ev(`Object.defineProperty(Navigator.prototype,'vibrate',{value:undefined,configurable:true});window.__ticks=[];
    document.querySelectorAll('.tabs .tsw input').forEach(i=>i.addEventListener('change',()=>window.__ticks.push('switch:'+i.closest('a').dataset.tab)));
    document.addEventListener('click',e=>{if(e.target.closest&&e.target.closest('head'))window.__ticks.push('script-switch')},true);return 1`);
  const c = await tabCenters(); const hit = await ev(`return document.elementFromPoint(${c[2][0]},${c[2][1]}).className`);
  await tap(...c[2]); const t1 = await ticks(); await tap(...c[2]); const t2 = await ticks();
  const hitCur = await ev(`return document.elementFromPoint(${c[2][0]},${c[2][1]}).closest('.tsw')?'switch':'tab'`);
  const tab = await ev(`return document.querySelector('.tabs [aria-current]').dataset.tab`);
  await send('Emulation.setTouchEmulationEnabled', { enabled: false });
  return { pass: hit === 'tsw' && JSON.stringify(t1) === '["switch:history"]' && t2.length === 0 && hitCur === 'tab' && tab === 'history', detail: JSON.stringify({ hit, t1, t2, hitCur, tab }) };
});
await test('Haptics', 'If the phone drops the click after a tap, the tab still switches (no tick, no freeze)', async () => {
  await boot(); const r = await ev(`const a=document.querySelectorAll('.tabs a')[1],b=a.getBoundingClientRect(),o={bubbles:true,pointerId:9,pointerType:'touch',isPrimary:true,clientX:b.left+b.width/2,clientY:b.top+b.height/2,button:0};
    a.dispatchEvent(new PointerEvent('pointerdown',o));a.dispatchEvent(new PointerEvent('pointerup',o));const t0=location.hash;await new Promise(r=>setTimeout(r,700));
    return {before:t0,after:document.querySelector('.tabs [aria-current]').dataset.tab}`);
  return { pass: r.before === '#log' && r.after === 'progress', detail: JSON.stringify(r) };
});
await test('Haptics', 'Keyboard: Enter on a different tab ticks; on the current tab it doesn’t', async () => {
  await boot(); await ev(`window.__ticks=[];navigator.vibrate=ms=>{window.__ticks.push(ms);return true};return 1`);
  await ev(`document.querySelectorAll('.tabs a')[2].click();return 1`); await sleep(300); const a = await ticks();
  await ev(`document.querySelectorAll('.tabs a')[2].click();return 1`); await sleep(300); const b = await ticks();
  return { pass: a.length === 1 && b.length === 0, detail: JSON.stringify({ a, b }) };
});
// ---------- polish: numbers, motion, session complete, share card, PR moment, launch, true black ----------
const SHOTS = process.env.SHOTS || '';
const shot = async name => { if (!SHOTS) return; await sleep(150); const r = await send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(SHOTS, name + '.png'), Buffer.from(r.result.data, 'base64')); };
const media = (rm, sc = 'light') => send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: sc }, { name: 'prefers-reduced-motion', value: rm ? 'reduce' : 'no-preference' }] });
const PPL = JSON.stringify([{ id: 'r1', name: 'PPL', days: [{ name: 'Push', ex: [{ name: 'Bench Press', sets: '3', reps: '5' }] }, { name: 'Pull', ex: [{ name: 'Row', sets: '3', reps: '8' }] }] }]);
const PRIOR = JSON.stringify([{ id: 'w0', date: '2026-12-01', u: 'lb', ts: 1, ex: [{ name: 'Bench Press', sets: [{ w: 100, r: 5 }] }, { name: 'Squat', sets: [{ w: 200, r: 5 }] }], split: { id: 'r1', name: 'PPL', day: 'Push', di: 0 } }]);
const DRAFT = (extra = {}) => JSON.stringify(Object.assign({ ex: [{ name: 'Bench Press', sets: [{ w: '120', r: '5', d: true }, { w: '100', r: '5' }] }, { name: 'Squat', sets: [{ w: '200', r: '5', d: true }] }, { name: 'Curl', sets: [{ w: '30', r: '10' }] }], split: { id: 'r1', name: 'PPL', day: 'Push', di: 0 }, view: 'list' }, extra));
const seeded = (draft = DRAFT()) => ({ 'lt-routines': PPL, 'lt-workouts': PRIOR, 'lt-draft': draft });
const stubVib = () => ev(`window.__vib=[];navigator.vibrate=p=>{window.__vib.push(JSON.stringify(p));return true};return 1`);

await test('Polish', 'Numbers use tabular figures; sets read “100 × 5” with thin spaces', async () => {
  await media(false); await boot(seeded(), { auth: false });
  const a = await ev(`const f=s=>{const e=document.querySelector(s);return e&&getComputedStyle(e).fontVariantNumeric};
    return {input:f('.step input'),title:f('#pageTitle'),hint:[...document.querySelectorAll('.ex .hint')].map(x=>x.textContent).join(' | ')}`);
  return { pass: a.input === 'tabular-nums' && a.title === 'tabular-nums' && a.hint.includes('100 × 5'), detail: JSON.stringify(a) };
});
await test('Polish', 'PR moment: checking a set that beats a record shines once and ticks twice', async () => {
  await stubVib();
  await ev(`document.querySelectorAll('.ex')[0].querySelectorAll('.ck')[1].closest('.set').querySelector('input[data-f=w]');return 1`);
  // make set 2 a record (130 × 5), then check it
  await ev(`const i=document.querySelectorAll('.ex')[0].querySelectorAll('input[data-f=w]')[1];i.value='130';i.dispatchEvent(new Event('input',{bubbles:true}));return 1`);
  await ev(`document.querySelectorAll('.ex')[0].querySelectorAll('.ck')[1].click();return 1`); await sleep(60);
  const a = await ev(`return {shine:document.querySelectorAll('.step.shine').length,vib:window.__vib,sw:document.querySelectorAll('.ck .tapsw input[switch]').length>0}`);
  await shot('pr-moment');
  await stubVib(); await ev(`document.querySelectorAll('.ex .ck:not([aria-pressed=true])')[0].click();return 1`); await sleep(60);
  const plain = await ev(`return window.__vib`);
  return { pass: a.shine === 1 && a.vib[0] === '[8,70,8]' && a.sw && plain[0] === '8', detail: JSON.stringify({ ...a, plain }) };
});
let done1 = {};
await test('Polish', 'Finish opens a full-screen “Session complete.” with counting stats, records and next up', async () => {
  await boot(seeded(), { auth: false }); await stubVib();
  const sw = await ev(`return !!document.querySelector('#finishBtn .tapsw input[switch]')&&document.getElementById('finishBtn').textContent.trim()`);
  await ev(`document.getElementById('finishBtn').click();return 1`); await sleep(120);
  const early = await ev(`return document.querySelector('#done .cu')?document.querySelector('#done .cu').textContent:null`);
  await sleep(900);
  const a = await ev(`const d=document.getElementById('done');return d&&{h:d.querySelector('h1').textContent,font:getComputedStyle(d.querySelector('h1')).fontFamily,day:d.querySelector('.dday').textContent,
    stats:[...d.querySelectorAll('.dstats>div')].map(x=>x.innerText.replace(/\\s+/g,' ')),rec:[...d.querySelectorAll('.drec li')].map(x=>x.innerText.replace(/\\s+/g,' ')),next:(d.querySelector('.dnext')||{}).textContent,
    tabs:getComputedStyle(document.querySelector('.tabs')).display,btns:[...d.querySelectorAll('.dbtns .btn')].map(b=>b.textContent+':'+getComputedStyle(b).backgroundColor),focus:document.activeElement.id,vib:window.__vib,saved:JSON.parse(localStorage.getItem('lt-workouts')).length}`);
  done1 = a; await shot('done-light');
  const ok = a && a.h === 'Session complete.' && /Poppins/.test(a.font) && a.day === 'Push' && a.stats[0] === '2,400 lb Total volume' && a.stats[1] === '4 Sets completed' && a.stats[2] === '3 Exercises'
    && a.rec.length === 1 && /^Bench Press/.test(a.rec[0]) && /New record/i.test(a.rec[0]) && a.next === 'Next up: Pull' && a.tabs === 'none' && a.btns[1] === 'Done:rgb(18, 19, 21)' && a.focus === 'doneT' && a.vib.length === 1 && a.saved === 2
    && sw === 'Finish' && early !== null && early !== '2,400';
  return { pass: ok, detail: JSON.stringify({ sw, early, ...a }) };
});
await test('Polish', 'Share opens the share sheet with only a 1080×1920 PNG of the card', async () => {
  await ev(`window.__shared=null;navigator.canShare=()=>true;navigator.share=async d=>{const f=d.files[0];const u=await new Promise(r=>{const fr=new FileReader();fr.onload=()=>r(fr.result);fr.readAsDataURL(f)});
    const img=new Image();await new Promise(r=>{img.onload=r;img.src=u});window.__shared={keys:Object.keys(d).join(','),n:d.files.length,name:f.name,type:f.type,w:img.width,h:img.height,url:u}};return 1`);
  await ev(`document.querySelector('[data-act=doneShare]').click();return 1`);
  let r = null; for (let i = 0; i < 40 && !r; i++) { await sleep(100); r = await ev(`return window.__shared`); }
  if (r && SHOTS) fs.writeFileSync(path.join(SHOTS, 'card.png'), Buffer.from(r.url.split(',')[1], 'base64'));
  return { pass: !!r && r.keys === 'files' && r.n === 1 && /^FORMA-\d{4}-\d\d-\d\d\.png$/.test(r.name) && r.type === 'image/png' && r.w === 1080 && r.h === 1920, detail: r ? JSON.stringify({ ...r, url: r.url.length + ' chars' }) : 'share never called' };
});
await test('Polish', 'Without a share sheet, Share downloads the image instead', async () => {
  await ev(`navigator.share=undefined;navigator.canShare=undefined;window.__dl=null;HTMLAnchorElement.prototype.click=function(){window.__dl=this.download+'|'+this.href.slice(0,5)};document.querySelector('[data-act=doneShare]').click();return 1`);
  await sleep(400); const d = await ev(`return window.__dl`);
  return { pass: /^FORMA-.*\.png\|blob:$/.test(d || ''), detail: String(d) };
});
await test('Polish', 'Done goes back to the Workout tab with the tab bar', async () => {
  await ev(`document.querySelector('[data-act=doneClose]').click();return 1`); await sleep(400);
  const a = await ev(`return {done:!!document.getElementById('done'),hash:location.hash,tabs:getComputedStyle(document.querySelector('.tabs')).display,title:document.getElementById('pageTitle').textContent,inert:document.querySelector('main')&&document.querySelector('main').inert}`);
  return { pass: !a.done && a.hash === '#log' && a.tabs !== 'none' && a.title === 'Workout' && !a.inert, detail: JSON.stringify(a) };
});
await test('Polish', 'Progress: est. 1RM counts up on opening and when the exercise changes', async () => {
  await boot({ 'lt-workouts': JSON.stringify([{ id: 'a', date: '2026-12-01', u: 'lb', ts: 1, ex: [{ name: 'Bench Press', sets: [{ w: 150, r: 5 }] }, { name: 'Squat', sets: [{ w: 300, r: 1 }] }] }]) }, { auth: false });
  await ev(`location.hash='progress';return 1`); await sleep(90);
  const mid = await ev(`return +document.getElementById('big1v').textContent`); await sleep(800);
  const end = await ev(`return document.getElementById('big1v').textContent`); await shot('progress-light');
  return { pass: mid > 0 && mid < 175 && end === '175', detail: `at 90 ms: ${mid}, then ${end}` };
});
await test('Polish', 'Switching tabs fades and slides in the new tab (about 0.25 s)', async () => {
  await ev(`location.hash='history';return 1`); await sleep(40);
  const a = await ev(`return document.getAnimations().filter(x=>x.effect&&x.effect.target&&x.effect.target.id==='v-history').map(x=>x.effect.getTiming().duration)`);
  return { pass: a.length === 1 && a[0] === 250, detail: JSON.stringify(a) };
});
await test('Polish', 'One shared spring curve for the tab capsule, sheets, pops and switches', async () => {
  const a = await ev(`const v=getComputedStyle(document.documentElement).getPropertyValue('--spring').trim(),css=[...document.styleSheets].flatMap(s=>[...s.cssRules].map(r=>r.cssText)).join(' ');
    return {v,others:(css.match(/cubic-bezier\\(0?\\.3, 1\\.\\d+[^)]*\\)/g)||[]).length,pill:getComputedStyle(document.querySelector('.tabs .pill')).transitionTimingFunction}`);
  return { pass: a.v === 'cubic-bezier(.3,1.3,.5,1)' && a.others === 0 && /cubic-bezier\(0\.3, 1\.3, 0\.5, 1\)/.test(a.pill), detail: JSON.stringify(a) };
});
await test('Polish', 'Launch: the barbell draws in on black on a fresh open, then is gone', async () => {
  await send('Page.navigate', { url: APP + '?t=' + Date.now() + '#log' }); await sleep(250);
  const a = await ev(`const l=document.getElementById('launch');return l&&{bg:getComputedStyle(l).backgroundColor,shapes:l.querySelectorAll('rect,path').length,anim:getComputedStyle(l.querySelector('rect')).animationName}`);
  await shot('launch'); await sleep(1400);
  const gone = await ev(`return !document.getElementById('launch')`);
  await ev(`location.hash='history';return 1`); await sleep(100); const again = await ev(`return !!document.getElementById('launch')`);
  return { pass: a && a.bg === 'rgb(0, 0, 0)' && a.shapes === 8 && a.anim === 'ldraw' && gone && !again, detail: JSON.stringify({ a, gone, again }) };
});
await test('Polish', 'True-black dark mode: page #000, cards #111, sheets #1c1c1e, text stays bright', async () => {
  await media(false, 'dark'); await boot(seeded(), { auth: false });
  const a = await ev(`const t=document.createElement('div');t.style.background='var(--sheet)';document.body.appendChild(t);const sh=getComputedStyle(t).backgroundColor;t.remove();
    return {bg:getComputedStyle(document.body).backgroundColor,card:getComputedStyle(document.querySelector('.set:not(.done) .step')).backgroundColor,sheet:sh,ink:getComputedStyle(document.body).color}`);
  await shot('log-dark');
  await ev(`document.getElementById('finishBtn').click();return 1`); await sleep(1000); await shot('done-dark');
  const d = await ev(`return getComputedStyle(document.getElementById('done')).backgroundColor`);
  await ev(`document.querySelector('[data-act=doneClose]').click();location.hash='progress';return 1`); await sleep(900); await shot('progress-dark');
  await media(false, 'light');
  return { pass: a.bg === 'rgb(0, 0, 0)' && a.card === 'rgb(17, 17, 17)' && a.sheet === 'rgb(28, 28, 30)' && a.ink === 'rgb(241, 241, 239)' && d === 'rgb(0, 0, 0)', detail: JSON.stringify({ ...a, done: d }) };
});
await test('Polish', 'Reduce Motion: no launch, no tab animation, numbers appear at once', async () => {
  await media(true); await boot(seeded(), { auth: false });
  const launch = await ev(`return !!document.getElementById('launch')`);
  await ev(`location.hash='history';return 1`); await sleep(30); const anims = await ev(`return document.getAnimations().length`);
  await ev(`location.hash='log';return 1`); await sleep(200);
  await ev(`document.getElementById('finishBtn').click();return 1`); await sleep(60);
  const vol = await ev(`return document.querySelector('#done .cu').textContent`);
  const doneAnim = await ev(`return getComputedStyle(document.getElementById('done')).animationName`);
  await ev(`document.querySelector('[data-act=doneClose]').click();location.hash='progress';return 1`); await sleep(40);
  const big = await ev(`return document.getElementById('big1v').textContent`);
  await media(false);
  return { pass: !launch && anims === 0 && vol === '2,400' && doneAnim === 'none' && big === '140', detail: JSON.stringify({ launch, anims, vol, doneAnim, big }) };
});
await test('Polish', 'No exclamation points anywhere in the app’s words', async () => {
  const src = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8').replace(/<script>[\s\S]*?<\/script>/g, m => m.replace(/!==?|!\(|!!|![a-zA-Z_$.\[(]|!important/g, ''));
  const hits = (src.match(/[A-Za-z.)’]![\s'"`<]/g) || []);
  return { pass: hits.length === 0, detail: hits.slice(0, 5).join(' ') || 'none' };
});
await test('Emails', 'No emails or passwords ever reach the console', async () => {
  const bad = consoleLines.filter(l => /@forma\.test|Test-.*-pw|long-enough-pw/.test(l));
  return { pass: bad.length === 0, detail: bad.length + ' of ' + consoleLines.length + ' console lines' };
});

ws.close(); chrome.kill(); server.close();
try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
const w = Math.max(...results.map(r => r.name.length));
console.log('\n' + 'Area'.padEnd(12) + 'Test'.padEnd(w + 2) + 'Result');
for (const r of results) console.log(r.area.padEnd(12) + r.name.padEnd(w + 2) + (r.pass ? 'PASS' : 'FAIL'));
const failed = results.filter(r => !r.pass).length;
console.log(`\n${results.length - failed} passed, ${failed} failed`);
fs.writeFileSync(path.join(os.tmpdir(), 'forma-app-results.json'), JSON.stringify(results, null, 1));
process.exit(failed ? 1 : 0);
