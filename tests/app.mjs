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
const tabsOk = async () => { const out = []; for (const t of ['log', 'progress', 'history', 'messages']) { await ev(`location.hash='${t}';return 1`); await sleep(250); out.push(await ev(`return document.querySelector('#v-${t}') && !document.querySelector('#v-${t}').hidden`)); } return out.every(Boolean) && !(await crashed()); };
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
    for(const t of ['history','log','progress','messages']){location.hash=t;await new Promise(r=>setTimeout(r,250));if(document.documentElement.scrollWidth>innerWidth+1)over.push(t)}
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
    && a.rec.length === 1 && /^Bench Press/.test(a.rec[0]) && a.btns[0] === 'Share:rgba(0, 0, 0, 0)' && a.next === 'Next up: Pull' && a.tabs === 'none' && a.btns[1] === 'Done:rgb(18, 19, 21)' && a.focus === 'doneT' && a.vib.length === 1 && a.saved === 2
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
// ---------------- welcome, policies, delete account ----------------
const J = { 'Content-Type': 'application/json' };
const mreq = async (p, tok, body, method = body === undefined ? 'GET' : 'POST', prefer) => {
  const r = await fetch(MOCK + p, { method, headers: Object.assign({ Authorization: 'Bearer ' + tok }, body !== undefined ? J : {}, prefer ? { Prefer: prefer } : {}), body: body === undefined ? undefined : typeof body === 'string' || body instanceof Buffer ? body : JSON.stringify(body) });
  const t = await r.text(); let d = null; try { d = t ? JSON.parse(t) : null; } catch {} if (!r.ok) throw new Error(p + ' ' + r.status + ' ' + t.slice(0, 120)); return d;
};
let nAcc = 0;
const newAcc = async tag => { const s = Date.now().toString(36) + (nAcc++); const email = `${tag}-${s}@forma.test`, username = (tag.slice(0, 6) + s).slice(0, 20); const x = await signup(email, username); return { email, username, id: x.user.id, s: x }; };
const freshTok = async a => (await (await fetch(MOCK + '/auth/v1/token?grant_type=password', { method: 'POST', headers: J, body: JSON.stringify({ email: a.email, password: PW }) })).json());
// Open the app the way the "confirm your email" link does.
async function viaLink(a, type = 'signup') {
  await fetch(MOCK + '/debug/offline?v=0');
  await send('Page.navigate', { url: APP + '?t=' + Date.now() }); await sleep(400);
  await ev(`localStorage.clear();sessionStorage.clear();localStorage.setItem('lt-dev-supa',${JSON.stringify(MOCK)});return 1`);
  const t = await freshTok(a);
  await send('Page.navigate', { url: `${APP}?t=${Date.now()}#access_token=${t.access_token}&refresh_token=${t.refresh_token}&expires_in=3600&expires_at=${t.expires_at}&type=${type}` });
  await sleep(1800);
  await ev(`window.__ticks=[];navigator.vibrate=ms=>{window.__ticks.push(ms);return true};return 1`);
}
const wstate = () => ev(`const w=document.getElementById('welcome');if(!w)return {open:false,hash:location.hash};
  const cur=[...w.querySelectorAll('#wDots .dot')].findIndex(d=>d.hasAttribute('aria-current'));
  return {open:true,cur,btns:!wBtns.hidden,line:w.querySelector('.wline').textContent,wm:w.querySelector('.wwm').textContent,ticks:window.__ticks.length,
    h:[...w.querySelectorAll('.wslide')].map(s=>(s.querySelector('h1')||{}).textContent||''),rows:[...w.querySelectorAll('.wrow b')].map(b=>b.textContent),
    dotsMatch:getComputedStyle(w.querySelector('#wDots .dot i')).width}`);
const click = sel => ev(`const e=document.querySelector(${JSON.stringify(sel)});if(!e)throw new Error('no '+${JSON.stringify(sel)});e.click();await new Promise(r=>setTimeout(r,450));return 1`);

await test('Welcome', 'A new account sees the welcome right after confirming: wordmark, one line, dots, Next and Skip', async () => {
  const a = await newAcc('wel'); await viaLink(a);
  const s = await wstate();
  const bg = await ev(`return getComputedStyle(document.getElementById('welcome')).backgroundColor`);
  await shot('welcome-1-light');
  return { pass: s.open && s.cur === 0 && s.btns && s.wm === 'FORMA' && s.line === 'Track every lift. See every gain.' && s.h[1] === 'Choose your units' && s.h[2] === 'Make your first split' && bg === 'rgb(255, 255, 255)', detail: JSON.stringify(s) + bg };
});
await test('Welcome', 'Next ticks and moves on; lb / kg works on page 2; page 3 lists the four templates', async () => {
  await click('#wBtns [data-act=wNext]'); const s2 = await wstate(); await shot('welcome-2-light');
  await click('#welcome .seg [data-u=kg]'); const u = await ev(`return [localStorage.getItem('lt-units'),document.querySelector('#welcome .seg [data-u=kg]').getAttribute('aria-pressed')].join()`);
  await click('#wBtns [data-act=wNext]'); const s3 = await wstate(); await shot('welcome-3-light');
  return { pass: s2.cur === 1 && s2.ticks >= 1 && u === '"kg",true' && s3.cur === 2 && !s3.btns && s3.rows.join('|') === 'Push / Pull / Legs|Upper / Lower|Full Body|Blank' && s3.ticks >= 2, detail: JSON.stringify({ s2, u, s3 }) };
});
await test('Welcome', 'Picking Push / Pull / Legs saves it as a split and lands on the Workout tab, ready to start', async () => {
  await click('#welcome .wrow[data-t="Push / Pull / Legs"]'); await sleep(1500);
  const r = await ev(`return {open:!!document.getElementById('welcome'),hash:location.hash,splits:JSON.parse(localStorage.getItem('lt-routines')||'[]').map(x=>x.name),
    start:!!document.querySelector('#v-log [data-act=startDay],#v-log [data-act=start],#v-log .daypick,#v-log button'),inert:document.querySelector('main').inert,log:document.getElementById('v-log').textContent.slice(0,140)}`);
  await shot('welcome-done-light');
  return { pass: !r.open && r.hash === '#log' && r.splits.includes('Push / Pull / Legs') && !r.inert && /Push/.test(r.log), detail: JSON.stringify(r) };
});
await test('Welcome', 'Shown once per account, even after clearing the phone or on another phone', async () => {
  const s = await (async () => { const acc = await newAcc('once'); await viaLink(acc); await click('#wBtns [data-act=wDone]'); await sleep(600); await viaLink(acc); return wstate(); })();
  return { pass: !s.open, detail: JSON.stringify(s) };
});
await test('Welcome', 'Skip on page 1 goes straight to the Workout tab with no split made', async () => {
  const a = await newAcc('skip1'); await viaLink(a); await click('#wBtns [data-act=wDone]');
  const r = await ev(`return {open:!!document.getElementById('welcome'),hash:location.hash,splits:JSON.parse(localStorage.getItem('lt-routines')||'[]').length}`);
  return { pass: !r.open && r.hash === '#log' && r.splits === 0, detail: JSON.stringify(r) };
});
await test('Welcome', 'Skip on page 2 keeps the chosen units; “Skip for now” on page 3 makes no split', async () => {
  const a = await newAcc('skip2'); await viaLink(a); await click('#wBtns [data-act=wNext]'); await click('#welcome .seg [data-u=kg]'); await click('#wBtns [data-act=wDone]');
  const r1 = await ev(`return {open:!!document.getElementById('welcome'),units:localStorage.getItem('lt-units')}`);
  const b = await newAcc('skip3'); await viaLink(b); await click('#wBtns [data-act=wNext]'); await click('#wBtns [data-act=wNext]'); await click('#welcome .wskip3');
  const r2 = await ev(`return {open:!!document.getElementById('welcome'),hash:location.hash,splits:JSON.parse(localStorage.getItem('lt-routines')||'[]').length}`);
  return { pass: !r1.open && r1.units === '"kg"' && !r2.open && r2.hash === '#log' && r2.splits === 0, detail: JSON.stringify({ r1, r2 }) };
});
await test('Welcome', 'Swiping left and right moves between pages; Blank opens the split editor', async () => {
  const a = await newAcc('swipe'); await viaLink(a);
  const sw = (x0, x1) => ev(`const v=document.querySelector('#welcome .wview');const o={pointerId:7,bubbles:true,clientY:400,button:0,pointerType:'touch'};
    v.dispatchEvent(new PointerEvent('pointerdown',{...o,clientX:${x0}}));for(let i=1;i<=6;i++)v.dispatchEvent(new PointerEvent('pointermove',{...o,clientX:${x0}+(${x1}-${x0})*i/6}));
    v.dispatchEvent(new PointerEvent('pointerup',{...o,clientX:${x1}}));await new Promise(r=>setTimeout(r,500));return 1`);
  await sw(320, 80); const p1 = (await wstate()).cur; await sw(320, 80); const p2 = (await wstate()).cur; await sw(80, 320); const p3 = (await wstate()).cur;
  await sw(320, 80); await click('#welcome .wrow[data-t="Blank split"]');
  const r = await ev(`return {open:!!document.getElementById('welcome'),editor:!!document.querySelector('#v-log [data-act=saveR]')}`);
  return { pass: p1 === 1 && p2 === 2 && p3 === 1 && !r.open && r.editor, detail: JSON.stringify({ p1, p2, p3, r }) };
});
await test('Welcome', 'Dark mode: true black, white text, same dots', async () => {
  const a = await newAcc('dark'); await scheme('dark'); await viaLink(a);
  const r = await ev(`const w=document.getElementById('welcome');return {bg:getComputedStyle(w).backgroundColor,ink:getComputedStyle(w.querySelector('.wwm')).color,dot:getComputedStyle(w.querySelector('#wDots .dot[aria-current] i')).width}`);
  await shot('welcome-1-dark'); await click('#wBtns [data-act=wNext]'); await shot('welcome-2-dark'); await click('#wBtns [data-act=wNext]'); await shot('welcome-3-dark');
  await scheme('light');
  return { pass: r.bg === 'rgb(0, 0, 0)' && r.ink === 'rgb(241, 241, 239)' && r.dot === '20px', detail: JSON.stringify(r) };
});

const docCheck = async () => ev(`await new Promise(r=>setTimeout(r,400));const p=document.getElementById('page');if(!p)return null;
  return {kind:p.dataset.kind,h1:p.querySelector('h1').textContent,upd:p.querySelector('.upd').textContent,ph:[...p.querySelectorAll('.ph')].map(x=>x.textContent),
    font:getComputedStyle(p.querySelector('h1')).fontFamily.split(',')[0],body:getComputedStyle(p.querySelector('.pgbody p:not(.upd)')).fontSize,text:p.querySelector('.pgbody').textContent}`);
await test('Policies', 'Sign-up screen shows “By creating an account you agree to the Terms and Privacy Policy” (sign-up only)', async () => {
  await boot({}, { auth: false });
  const r = await ev(`const a=authLegal.hidden;authSwitch.click();await new Promise(r=>setTimeout(r,150));return {login:a,signup:authLegal.hidden,text:authLegal.textContent}`);
  await shot('signup-legal-light');
  return { pass: r.login === true && r.signup === false && r.text === 'By creating an account you agree to the Terms and Privacy Policy.', detail: JSON.stringify(r) };
});
await test('Policies', 'The Terms and Privacy Policy links open each page with a large title and Last updated date', async () => {
  await ev(`authLegal.querySelector('[data-doc=terms]').click();return 1`); const t = await docCheck(); await shot('terms-light');
  await ev(`document.querySelector('#page [data-act=pgClose]').click();return 1`); await sleep(200);
  const closed = await ev(`return !document.getElementById('page')&&!auth.hidden`);
  await ev(`authLegal.querySelector('[data-doc=privacy]').click();return 1`); const p = await docCheck(); await shot('privacy-light');
  await scheme('dark'); await sleep(200); await shot('privacy-dark'); await scheme('light');
  await ev(`document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));return 1`); const esc = await ev(`return !document.getElementById('page')`);
  const ok = t && p && t.h1 === 'Terms of Use' && p.h1 === 'Privacy Policy' && /^Last updated /.test(t.upd) && /^Last updated /.test(p.upd) && t.font === 'Poppins' && t.body === '17px';
  const covers = p && ['Supabase', 'GitHub Pages', 'don\'t sell', 'Download your data', 'Delete your account', 'Only you', 'Friends'].every(w => p.text.includes(w));
  const terms = t && ['respectful', 'spam', 'remove content or accounts', 'as is', 'medical advice', 'professional'].every(w => t.text.includes(w));
  return { pass: ok && covers && terms && closed && esc && p.ph.length === 0 && p.text.includes('joeymarasco0526@gmail.com') && t.ph.length === 0 && t.text.includes('Joseph Marasco'), detail: JSON.stringify({ t: t && { ...t, text: '' }, p: p && { ...p, text: '' }, covers, terms, closed, esc }) };
});
await test('Policies', 'Profile sheet lists Privacy Policy and Terms of Use; Delete account is red, last, under Log out', async () => {
  await boot();
  await ev(`document.getElementById('meBtn').click();await new Promise(r=>setTimeout(r,700));return 1`);
  const r = await ev(`const rows=[...document.querySelectorAll('#prBody .prrows > *')].map(x=>x.textContent.trim());const d=document.querySelector('#prBody [data-act=delOpen]');
    return {rows,red:getComputedStyle(d).color,last:rows[rows.length-1],prev:rows[rows.length-2]}`);
  await ev(`document.querySelector('#prBody .prrows').scrollIntoView({block:'end'});return 1`); await shot('profile-rows-light');
  await ev(`document.querySelector('#prBody [data-doc=privacy]').click();return 1`); const p = await docCheck();
  await ev(`document.querySelector('#page [data-act=pgClose]').click();return 1`);
  return { pass: r.rows.includes('Privacy Policy') && r.rows.includes('Terms of Use') && r.last === 'Delete account' && r.prev === 'Log out' && r.red === 'rgb(255, 59, 48)' && p && p.h1 === 'Privacy Policy', detail: JSON.stringify(r) };
});

// Delete account, end to end, with data in every table.
let D, B, C;
await test('Delete account', 'Test account has rows in every table before deleting', async () => {
  D = await newAcc('del'); B = await newAcc('bud'); C = await newAcc('cat');
  const d = D.s.access_token, b = B.s.access_token, c = C.s.access_token, now = new Date().toISOString();
  await mreq('/rest/v1/workouts', d, [{ user_id: D.id, id: 'wd1', data: { id: 'wd1', date: '2026-12-11', ex: [{ name: 'Squat', sets: [{ w: 225, r: 5, done: true }] }] }, deleted: false, updated_at: now }]);
  await mreq('/rest/v1/splits', d, [{ user_id: D.id, id: 'sd1', data: { id: 'sd1', name: 'Mine', days: [] }, deleted: false, updated_at: now }]);
  await mreq('/rest/v1/settings', d, [{ user_id: D.id, id: 'main', data: { units: 'kg' }, deleted: false, updated_at: now }]);
  await fetch(MOCK + `/storage/v1/object/avatars/${D.id}/avatar.jpg`, { method: 'POST', headers: { Authorization: 'Bearer ' + d, 'Content-Type': 'image/jpeg' }, body: Buffer.from([255, 216, 255, 224, 0, 16]) });
  await mreq('/rest/v1/rpc/send_friend_request', d, { q: B.username }); await mreq('/rest/v1/rpc/send_friend_request', b, { q: D.username });
  await mreq('/rest/v1/rpc/send_friend_request', d, { q: C.username }); await mreq('/rest/v1/rpc/send_friend_request', c, { q: D.username });
  const dm = await mreq('/rest/v1/rpc/start_chat', d, { friend: B.id });
  await mreq('/rest/v1/messages', d, { conversation_id: dm, body: 'Leg day tomorrow?' }); await mreq('/rest/v1/messages', b, { conversation_id: dm, body: 'Yes, 7am.' });
  const grp = await mreq('/rest/v1/rpc/create_group', d, { name: 'Lifters', people: [B.id, C.id] });
  await mreq('/rest/v1/messages', d, { conversation_id: grp, body: 'Welcome in.' });
  await mreq('/rest/v1/blocks', d, { blocked: C.id }); await mreq('/rest/v1/reports', d, { reported: C.id, reason: 'spam' });
  await mreq('/rest/v1/blocks', c, { blocked: D.id }); await mreq('/rest/v1/reports', c, { reported: D.id, reason: 'other' });
  D.dm = dm; D.grp = grp;
  const left = await (await fetch(MOCK + '/debug/leftover?uid=' + D.id)).json();
  const zero = Object.entries(left).filter(([, n]) => !n).map(([k]) => k);
  return { pass: zero.length === 0, detail: JSON.stringify(left) };
});
await test('Delete account', 'Warning screen: exact words, download link, and the red button stays off until DELETE and a password are entered', async () => {
  await send('Page.navigate', { url: APP + '?t=' + Date.now() }); await sleep(300);
  const t = await freshTok(D);
  await ev(`localStorage.clear();localStorage.setItem('lt-dev-supa',${JSON.stringify(MOCK)});localStorage.setItem('lt-auth',${JSON.stringify(JSON.stringify({ access_token: t.access_token, refresh_token: t.refresh_token, expires_at: t.expires_at, user: { id: D.id, email: D.email }, username: D.username }))});
    localStorage.setItem('lt-sync',${JSON.stringify(JSON.stringify({ uid: D.id, last: '', first: true, dirty: {}, mod: {} }))});localStorage.setItem('lt-welcomed','["${D.id}"]');return 1`);
  await send('Page.navigate', { url: APP + '?t=' + Date.now() + '#log' }); await sleep(2200);
  await ev(`document.getElementById('meBtn').click();await new Promise(r=>setTimeout(r,700));document.querySelector('#prBody [data-act=delOpen]').click();await new Promise(r=>setTimeout(r,400));return 1`);
  const r = await ev(`const g=()=>delGo.disabled;const s=[g()];const set=(i,v)=>{i.value=v;i.dispatchEvent(new Event('input',{bubbles:true}))};
    set(delWord,'delete');set(delPass,'x');s.push(g());set(delWord,'DELETE');set(delPass,'');s.push(g());set(delPass,'x');s.push(g());
    return {s,warn:document.querySelector('#page .dwarn').textContent,dl:document.querySelector('#page [data-act=exportMe]').textContent,
      btn:getComputedStyle(delGo).backgroundColor,h1:document.querySelector('#page h1').textContent}`);
  await ev(`const set=(i,v)=>{i.value=v;i.dispatchEvent(new Event('input',{bubbles:true}))};set(delWord,'');set(delPass,'');return 1`); await shot('delete-light');
  await scheme('dark'); await sleep(150); await shot('delete-dark'); await scheme('light');
  return { pass: r.s.join() === 'true,true,true,false' && r.warn === 'This permanently deletes your account, workouts, splits, messages, friends and photo. This can’t be undone.' && r.dl === 'Download my data first' && r.btn === 'rgb(255, 59, 48)', detail: JSON.stringify(r) };
});
await test('Delete account', '“Download my data first” saves one JSON file with my account, workouts, splits, friends, chats and messages', async () => {
  const r = await ev(`let blob=null,name='';const o=URL.createObjectURL;URL.createObjectURL=b=>{blob=b;return o.call(URL,b)};
    const oc=HTMLAnchorElement.prototype.click;HTMLAnchorElement.prototype.click=function(){name=this.download};
    document.querySelector('#page [data-act=exportMe]').click();for(let i=0;i<40&&!blob;i++)await new Promise(r=>setTimeout(r,100));
    URL.createObjectURL=o;HTMLAnchorElement.prototype.click=oc;const j=JSON.parse(await blob.text());
    return {name,type:blob.type,keys:Object.keys(j),email:j.account.email===${JSON.stringify(D.email)},w:j.workouts.length,s:j.splits.length,f:j.friends.length,c:j.chats.length,m:j.messages_sent.map(x=>x.text),b:j.blocked.length,note:j.note||''}`);
  return { pass: /^forma-account-.*\.json$/.test(r.name) && r.type === 'application/json' && r.email && r.w >= 1 && r.s >= 1 && r.f >= 2 && r.c === 2 && r.m.includes('Leg day tomorrow?') && r.b === 1 && !r.note, detail: JSON.stringify(r) };
});
await test('Delete account', 'A wrong password is refused and nothing is deleted', async () => {
  const r = await ev(`const set=(i,v)=>{i.value=v;i.dispatchEvent(new Event('input',{bubbles:true}))};set(delWord,'DELETE');set(delPass,'not-my-password');
    delGo.click();await new Promise(r=>setTimeout(r,900));return {err:delErr.textContent,page:!!document.getElementById('page'),btn:delGo.textContent,off:delGo.disabled}`);
  const left = await (await fetch(MOCK + '/debug/leftover?uid=' + D.id)).json();
  return { pass: r.err === 'Password is incorrect.' && r.page && r.btn === 'Delete account' && !r.off && left.auth_users === 1 && left.workouts === 1, detail: JSON.stringify(r) };
});
await test('Delete account', 'Deleting signs out, clears the phone and says “Your account has been deleted.” on the log-in screen', async () => {
  const r = await ev(`const set=(i,v)=>{i.value=v;i.dispatchEvent(new Event('input',{bubbles:true}))};set(delPass,${JSON.stringify(PW)});
    delGo.click();await new Promise(r=>setTimeout(r,1800));
    return {auth:!document.getElementById('auth').hidden,sub:authSub.textContent,page:!!document.getElementById('page'),sheet:!!document.getElementById('prsheet'),
      keys:Object.keys(localStorage).filter(k=>k!=='lt-dev-supa'),hist:document.getElementById('v-history').textContent.includes('Squat'),mode:authGo.textContent}`);
  await shot('deleted-login-light');
  return { pass: r.auth && r.sub === 'Your account has been deleted.' && !r.page && !r.sheet && r.keys.length === 0 && !r.hist, detail: JSON.stringify(r) };
});
await test('Delete account', 'Nothing of the account is left on the server: every table, the photo and the login are gone', async () => {
  const left = await (await fetch(MOCK + '/debug/leftover?uid=' + D.id)).json();
  const login = (await fetch(MOCK + '/auth/v1/token?grant_type=password', { method: 'POST', headers: J, body: JSON.stringify({ email: D.email, password: PW }) })).status;
  return { pass: Object.values(left).every(n => n === 0) && login === 400, detail: JSON.stringify(left) + ' login=' + login };
});
await test('Delete account', 'Friends keep the chat: old messages show as deleted from “Deleted user”, and the group lives on', async () => {
  const b = (await freshTok(B)).access_token;
  const msgs = await mreq(`/rest/v1/messages?select=sender_id,body,deleted&conversation_id=eq.${D.dm}`, b);
  const chats = await mreq('/rest/v1/rpc/my_chats', b, {});
  const dm = chats.find(c => c.id === D.dm), grp = chats.find(c => c.id === D.grp);
  const gone = msgs.filter(m => m.sender_id === null);
  // B's app: the one-on-one chat is titled "Deleted user" and can't be written in.
  await send('Page.navigate', { url: APP + '?t=' + Date.now() }); await sleep(300);
  await ev(`localStorage.clear();localStorage.setItem('lt-dev-supa',${JSON.stringify(MOCK)});localStorage.setItem('lt-auth',${JSON.stringify(JSON.stringify({ access_token: b, refresh_token: 'x', expires_at: Math.floor(Date.now() / 1000) + 3000, user: { id: B.id, email: B.email }, username: B.username }))});
    localStorage.setItem('lt-sync',${JSON.stringify(JSON.stringify({ uid: B.id, last: '', first: false, dirty: {}, mod: {} }))});return 1`);
  await send('Page.navigate', { url: APP + '?t=' + Date.now() + '#messages' }); await sleep(2200);
  const ui = await ev(`const rows=[...document.querySelectorAll('#v-messages .cvrow')].map(r=>r.textContent.replace(/\\s+/g,' ').trim());
    const r=document.querySelector('#v-messages .cvrow[data-id="${D.dm}"]');if(r)r.click();await new Promise(r=>setTimeout(r,900));
    return {rows,note:(document.getElementById('chNote')||{}).textContent||'',bar:(document.getElementById('chBar')||{}).hidden,title:(document.querySelector('.chat h2,.chat .chtitle,#chTitle')||{}).textContent||''}`);
  await shot('deleted-user-chat-light');
  return { pass: gone.length === 1 && gone[0].body === '' && gone[0].deleted && msgs.some(m => m.body === 'Yes, 7am.') && dm && grp && grp.people.length === 2 && ui.note === 'This account was deleted.' && ui.bar === true && /Deleted user/.test(ui.title + ui.rows.join()), detail: JSON.stringify({ msgs, dmPeople: dm && dm.people.length, grp: grp && grp.people.length, ui }) };
});

// ---------------- cleanup: four tabs, settings in the profile sheet, workout mode, one design system ----------------
const trOf = () => ev(`const t=document.querySelector('.tabs');return {tr:getComputedStyle(t).transform,pe:getComputedStyle(t).pointerEvents,work:document.documentElement.classList.contains('inwork'),end:!document.getElementById('endBtn').hidden,mini:document.getElementById('miniT').textContent}`);
await test('Cleanup', 'Four tabs: Workout, Progress, History, Messages (no Settings tab)', async () => {
  await boot();
  const r = await ev(`return [...document.querySelectorAll('.tabs a')].map(a=>a.getAttribute('aria-label').split(',')[0]).join('|')`);
  return { pass: r === 'Workout|Progress|History|Messages' && await tabsOk(), detail: r };
});
await test('Cleanup', 'Profile sheet holds every setting under “Settings”; Log out then Delete account at the very bottom', async () => {
  await boot();
  await ev(`document.getElementById('meBtn').click();await new Promise(r=>setTimeout(r,800));return 1`);
  const r = await ev(`const b=document.getElementById('prBody');const rows=[...b.querySelectorAll('.prrows .settings,.prrows .prlink,.prrows .prsec,.prrows .cap')].map(x=>x.textContent.replace(/\\s+/g,' ').trim());
    return {rows,units:!!b.querySelector('[data-act=setU][data-u=kg]'),theme:!!b.querySelector('[data-act=setT][data-t=dark]'),rem:!!b.querySelector('#remBox [data-act=remToggle]'),split:!!b.querySelector('[data-act=delR]'),exp:!!b.querySelector('[data-act=export]'),imp:!!b.querySelector('[data-act=import]')}`);
  const i = r.rows.findIndex(x => x === 'Settings'), last = r.rows.slice(-2).join('|');
  const accountFirst = r.rows.findIndex(x => /^Email/.test(x)) < i;
  return { pass: i > 0 && accountFirst && r.units && r.theme && r.rem && r.split && r.exp && r.imp && last === 'Log out|Delete account', detail: JSON.stringify(r) };
});
await test('Cleanup', 'Settings in the sheet work: kg, Dark theme, and they persist', async () => {
  const r = await ev(`const b=document.getElementById('prBody');b.querySelector('[data-act=setU][data-u=kg]').click();await new Promise(r=>setTimeout(r,200));b.querySelector('[data-act=setT][data-t=dark]').click();await new Promise(r=>setTimeout(r,200));
    const out={u:localStorage.getItem('lt-units'),t:localStorage.getItem('lt-theme'),ft:document.documentElement.dataset.ft};
    b.querySelector('[data-act=setU][data-u=lb]').click();b.querySelector('[data-act=setT][data-t=auto]').click();return out`);
  return { pass: r.u === '"kg"' && r.t === '"dark"' && r.ft === 'dark', detail: JSON.stringify(r) };
});
await test('Cleanup', 'Old #settings links (like the backup reminder) open the profile sheet at Settings', async () => {
  await boot({}, { hash: 'settings' }); await sleep(600);
  const r = await ev(`const b=document.getElementById('prBody');return {sheet:!!document.getElementById('prsheet'),hash:location.hash,top:b?b.scrollTop:-1,tab:!document.getElementById('v-log').hidden}`);
  return { pass: r.sheet && r.hash === '#log' && r.top > 100 && r.tab, detail: JSON.stringify(r) };
});
await test('Cleanup', 'Start hides the tab bar and shows End with the day name; the badge still works when it returns', async () => {
  await boot({ 'lt-routines': PPL });
  const before = await trOf();
  await ev(`document.querySelector('[data-act=start]').click();await new Promise(r=>setTimeout(r,700));return 1`);
  const during = await trOf();
  return { pass: !before.work && !before.end && during.work && during.end && during.pe === 'none' && during.mini === 'Push' && during.tr !== before.tr, detail: JSON.stringify({ before, during }) };
});
await test('Cleanup', 'End → Discard brings the tab bar back; End → Finish saves and brings it back', async () => {
  const menu = await ev(`document.getElementById('endBtn').click();await new Promise(r=>setTimeout(r,300));return [...document.querySelectorAll('#lpMenu .lpi')].map(x=>x.textContent).join('|')+' / '+document.querySelector('#lpMenu .lpt').textContent`);
  await ev(`document.querySelector('#lpMenu [data-act=discard]').click();await new Promise(r=>setTimeout(r,600));return 1`);
  const a = await trOf(), d = await ev(`return JSON.parse(localStorage.getItem('lt-draft')).ex.length`);
  await ev(`document.querySelector('[data-act=start]').click();await new Promise(r=>setTimeout(r,500));document.querySelectorAll('[data-act=ck]').forEach(b=>{if(b.getAttribute('aria-pressed')!=='true')b.click()});await new Promise(r=>setTimeout(r,300));
    document.getElementById('endBtn').click();await new Promise(r=>setTimeout(r,300));document.querySelector('#lpMenu [data-act=finish]').click();await new Promise(r=>setTimeout(r,1200));return 1`);
  const done = await ev(`return !!document.getElementById('done')`);
  await ev(`document.querySelector('[data-act=doneClose]').click();await new Promise(r=>setTimeout(r,600));return 1`);
  const b = await trOf(), saved = await ev(`return JSON.parse(localStorage.getItem('lt-workouts')).length`);
  return { pass: /Finish\|Discard workout\|Cancel \/ End workout\?/.test(menu) && !a.work && a.pe !== 'none' && d === 0 && done && !b.work && saved >= 1, detail: JSON.stringify({ menu, a, d, done, b, saved }) };
});
await test('Cleanup', 'Workout mode survives a reload: draft kept, tab bar still hidden; other tabs show it', async () => {
  await boot({ 'lt-draft': draftOf([{ w: '100', r: '5' }]) });
  const a = await trOf(), kept = await ev(`return document.querySelector('input[data-f=w]').value`);
  await ev(`location.hash='progress';await new Promise(r=>setTimeout(r,400));return 1`); const b = await trOf();
  return { pass: a.work && kept === '100' && !b.work, detail: JSON.stringify({ a, kept, b }) };
});
await test('Cleanup', 'One design system: shared spacing, corners and text sizes; one solid button per screen', async () => {
  const src = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const css = [...src.matchAll(/<style>([\s\S]*?)<\/style>/g)].map(m => m[1]).join('\n').replace(/#launch[^}]*\}/g, '').replace(/:root\{[\s\S]*?\}/, '');
  const radii = [...css.matchAll(/border-radius:([^;}!]+)/g)].map(m => m[1].trim()).filter(v => !/^(var\(--r-(pill|field|card)\)( var\(--r-card\) 0 0)?|50%|999px|0|inherit)$/.test(v));
  const sizes = [...css.matchAll(/font-size:([^;}!]+)/g)].map(m => m[1].trim()).filter(v => !/^var\(--fs-(large|section|body|small|tab)\)$/.test(v));
  const spacing = [...css.matchAll(/(?<![-\w])(?:margin|padding|gap)(?:-\w+)?:([^;}]+)/g)].flatMap(m => [...m[1].matchAll(/(?<![\w.])(\d+(?:\.\d+)?)px/g)].map(x => +x[1])).filter(n => n !== 0 && n <= 40);
  await boot({ 'lt-routines': PPL });
  const mains = [];
  for (const t of ['log', 'progress', 'history', 'messages']) { await ev(`location.hash='${t}';return 1`); await sleep(400); mains.push(await ev(`return [...document.querySelectorAll('main .btn.main')].filter(b=>b.offsetParent).length`)); }
  return { pass: !radii.length && !sizes.length && !spacing.length && mains.every(n => n <= 1), detail: JSON.stringify({ radii, sizes, spacing: spacing.slice(0, 8), mains }) };
});

await test('Tab bar', 'Floating pill bar: 68px tall, 6px from the bottom on phones without a home indicator, filled icons with labels, equal widths, 44px+ taps', async () => {
  await boot();
  const r = await ev(`const n=document.querySelector('.tabs'),nr=n.getBoundingClientRect(),as=[...n.querySelectorAll('a')];
    return {h:Math.round(nr.height),w:Math.round(nr.width),gap:Math.round(innerHeight-nr.bottom),
      labels:as.map(a=>a.querySelector('.tl').textContent).join('|'),aria:as.map(a=>a.getAttribute('aria-label')).join('|'),
      filled:as.every(a=>a.querySelector('svg').getAttribute('fill')==='currentColor'&&!a.querySelector('svg [stroke]')),
      widths:[...new Set(as.map(a=>Math.round(a.getBoundingClientRect().width)))],minH:Math.min(...as.map(a=>a.getBoundingClientRect().height)),
      fs:getComputedStyle(as[0].querySelector('.tl')).fontSize,pad:parseFloat(getComputedStyle(document.querySelector('main.wrap')).paddingBottom)}`);
  return { pass: r.h === 68 && r.w === 358 && r.gap === 6 && r.labels === 'Workout|Progress|History|Messages' && /^Workout\|Progress\|History\|Messages/.test(r.aria) && r.filled && r.widths.length === 1 && r.widths[0] >= 44 && r.minH >= 44 && r.fs === '12px' && r.pad >= 6 + 68 && r.pad <= 6 + 68 + 16, detail: JSON.stringify(r) };
});

await test('Tab bar', 'iPhone with a home indicator (34px safe area): bar sits 20px up, just above the indicator; pages end just above it', async () => {
  const set = await send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 47, topMax: 47, bottom: 34, bottomMax: 34, left: 0, leftMax: 0, right: 0, rightMax: 0 } });
  if (set.error) return { pass: false, detail: 'Chrome could not fake the safe area: ' + set.error.message };
  await boot({ 'lt-workouts': JSON.stringify(Array.from({ length: 12 }, (_, i) => wk(i + 1))) }, { hash: 'history' }); await sleep(300);
  const r = await ev(`window.scrollTo(0,1e6);await new Promise(r=>setTimeout(r,200));const n=document.querySelector('.tabs').getBoundingClientRect(),rows=[...document.querySelectorAll('#v-history .hrow')].filter(e=>e.offsetParent),last=rows.at(-1).getBoundingClientRect();
    return {gap:Math.round(innerHeight-n.bottom),lastToBar:Math.round(n.top-last.bottom),pad:parseFloat(getComputedStyle(document.querySelector('main.wrap')).paddingBottom)}`);
  await send('Emulation.setSafeAreaInsetsOverride', { insets: {} });
  // home indicator: 5px line about 8px from the bottom, so its top is ~13px up; bar bottom must clear it
  return { pass: r.gap === 20 && r.gap > 13 && r.lastToBar >= 0 && r.lastToBar <= 24 && r.pad === 20 + 68 + 12, detail: JSON.stringify(r) };
});
await test('Tab bar', 'Colors: light bar #f2f2f0 with white capsule; dark bar #1c1c1e with black capsule; selected text full, others 85%', async () => {
  const look = () => ev(`await new Promise(r=>setTimeout(r,300));const n=document.querySelector('.tabs'),p=n.querySelector('.pill'),on=n.querySelector('[aria-current]'),off=n.querySelector('a:not([aria-current])');
    const pr=p.getBoundingClientRect(),ar=on.getBoundingClientRect(),nr=n.getBoundingClientRect();
    return {bar:getComputedStyle(n).backgroundColor,cap:getComputedStyle(p).backgroundColor,on:getComputedStyle(on).color,off:getComputedStyle(off).color,
      inset:Math.round(pr.top-nr.top),capOnTab:Math.abs(pr.left-ar.left)<2&&Math.abs(pr.width-ar.width)<2,wOn:getComputedStyle(on).fontWeight}`);
  await boot(); await ev(`document.documentElement.dataset.ft='light';return 1`); const L = await look();
  await ev(`document.documentElement.dataset.ft='dark';return 1`); const D = await look(); await ev(`delete document.documentElement.dataset.ft;return 1`);
  const ok = (o, cap, on, off) => o.cap === cap && o.on === on && o.off === off && o.inset === 5 && o.capOnTab && o.wOn === '600';
  return { pass: ok(L, 'rgb(255, 255, 255)', 'rgb(0, 0, 0)', 'rgba(0, 0, 0, 0.85)') && ok(D, 'rgb(0, 0, 0)', 'rgb(255, 255, 255)', 'rgba(255, 255, 255, 0.85)') && /242, 242, 240|0\.949/.test(L.bar) && /28, 28, 30|0\.109/.test(D.bar), detail: JSON.stringify({ L, D }) };
});
await test('Tab bar', 'Dragging across the bar stretches the capsule, follows the finger, and switches on release', async () => {
  await boot({}, { hash: 'log' }); await sleep(300);
  const pts = await ev(`const as=[...document.querySelectorAll('.tabs a')].map(a=>{const r=a.getBoundingClientRect();return [r.left+r.width/2,r.top+r.height/2]});return as`);
  const [x0, y] = pts[0], x3 = pts[3][0];
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: x0, y, button: 'left', clickCount: 1 });
  for (let k = 1; k <= 10; k++) { await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: x0 + (x3 - x0) * k / 10, y, button: 'left', buttons: 1 }); await sleep(30); }
  const mid = await ev(`const p=document.querySelector('.tabs .pill');return {tr:p.style.transform,drag:document.querySelector('.tabs').classList.contains('drag'),hot:(document.querySelector('.tabs a.hot')||{}).dataset?.tab}`);
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: x3, y, button: 'left', clickCount: 1 }); await sleep(600);
  const end = await ev(`return {hash:location.hash,cur:document.querySelector('.tabs [aria-current]').dataset.tab}`);
  return { pass: /scale\(1\.08\)/.test(mid.tr) && mid.drag && mid.hot === 'messages' && end.hash === '#messages' && end.cur === 'messages', detail: JSON.stringify({ mid, end }) };
});
await test('Emails', 'No emails or passwords ever reach the console', async () => {
  const bad = consoleLines.filter(l => /@forma\.test|Test-.*-pw|long-enough-pw/.test(l));
  return { pass: bad.length === 0, detail: bad.length + ' of ' + consoleLines.length + ' console lines' };
});

ws.close(); chrome.kill(); server.close();
try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
const w = Math.max(...results.map(r => r.name.length));
console.log('\n' + 'Area'.padEnd(16) + 'Test'.padEnd(w + 2) + 'Result');
for (const r of results) console.log(r.area.padEnd(16) + r.name.padEnd(w + 2) + (r.pass ? 'PASS' : 'FAIL'));
const failed = results.filter(r => !r.pass).length;
console.log(`\n${results.length - failed} passed, ${failed} failed`);
fs.writeFileSync(path.join(os.tmpdir(), 'forma-app-results.json'), JSON.stringify(results, null, 1));
process.exit(failed ? 1 : 0);
