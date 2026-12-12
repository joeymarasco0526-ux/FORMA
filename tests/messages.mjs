// FORMA Messages: three people (Alice, Bob, Carol) in three separate browser
// windows at iPhone size, against the local Supabase stand-in with live updates.
// Alice is friends with Bob and Carol; Bob and Carol are not friends.
//
// 1. Start the stand-in:  CONFIRM=1 node supabase/tests/mock.mjs   (port 54321)
// 2. node tests/messages.mjs [path to FORMA folder]
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const ROOT = path.resolve(process.argv[2] || path.join(path.dirname(new URL(import.meta.url).pathname), '..'));
const PORT = 8782, DBG = 9342, MOCK = 'http://localhost:54321', APP = `http://localhost:${PORT}/`;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const types = { '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json', '.png': 'image/png', '.woff2': 'font/woff2', '.ico': 'image/x-icon' };
const server = http.createServer((req, res) => {
  let p = decodeURIComponent(new URL(req.url, 'http://x').pathname); if (p.endsWith('/')) p += 'index.html';
  const f = path.join(ROOT, p); if (!f.startsWith(ROOT) || !fs.existsSync(f)) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { 'Content-Type': types[path.extname(f)] || 'application/octet-stream', 'Cache-Control': 'no-store' }); res.end(fs.readFileSync(f));
});
await new Promise(r => server.listen(PORT, r));
try { await fetch(MOCK + '/debug/log'); } catch { console.error('Start the stand-in first: CONFIRM=1 node supabase/tests/mock.mjs'); process.exit(2); }
for (const k of ['offline', 'down', 'realtime']) await fetch(`${MOCK}/debug/${k}?v=${k === 'realtime' ? 1 : 0}`);

// ---- browser with one private window per person ----
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'forma-msg-'));
const chrome = spawn('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ['--headless=new', `--remote-debugging-port=${DBG}`, `--user-data-dir=${profile}`, '--no-first-run', 'about:blank'], { stdio: 'ignore' });
let ver; for (let i = 0; i < 50; i++) { try { ver = await (await fetch(`http://127.0.0.1:${DBG}/json/version`)).json(); break; } catch { await sleep(200); } }
const ws = new WebSocket(ver.webSocketDebuggerUrl); await new Promise(r => ws.onopen = r);
let mid = 0; const pending = new Map(), errors = {};
ws.onmessage = m => {
  const d = JSON.parse(m.data);
  if (d.id && pending.has(d.id)) { pending.get(d.id)(d); pending.delete(d.id); }
  if (d.method === 'Runtime.exceptionThrown') (errors[d.sessionId] ||= []).push(d.params.exceptionDetails.exception?.description || d.params.exceptionDetails.text);
};
const cdp = (method, params = {}, sessionId) => new Promise(r => { const i = ++mid; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params, sessionId })); });
async function window_(name) {
  const { result: { browserContextId } } = await cdp('Target.createBrowserContext');
  const { result: { targetId } } = await cdp('Target.createTarget', { url: 'about:blank', browserContextId });
  const { result: { sessionId } } = await cdp('Target.attachToTarget', { targetId, flatten: true });
  const p = { name, sid: sessionId,
    send: (m, a) => cdp(m, a, sessionId),
    async ev(expr) { const r = await cdp('Runtime.evaluate', { expression: `(async()=>{${expr}})()`, awaitPromise: true, returnByValue: true }, sessionId);
      if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description || 'eval failed'); return r.result?.result?.value; },
    async go(hash) { await this.send('Page.navigate', { url: APP + '?t=' + Date.now() + '#' + hash }); await sleep(1300); },
    async until(expr, ms = 6000) { const t0 = Date.now(); while (Date.now() - t0 < ms) { try { if (await this.ev(expr)) return Date.now() - t0; } catch {} await sleep(100); } return -1; },
    click: sel => p.ev(`const b=document.querySelector(${JSON.stringify(sel)});if(!b)throw new Error('missing ${sel.replace(/'/g, '')}');b.click();return 1`),
    clickText: (sel, text) => p.ev(`const all=[...document.querySelectorAll(${JSON.stringify(sel)})],t=${JSON.stringify(text)},tx=x=>x.textContent.trim();const b=all.find(x=>tx(x)===t)||all.find(x=>tx(x).startsWith(t))||all.find(x=>tx(x).includes(t));if(!b)throw new Error('missing '+${JSON.stringify(text)});b.click();return 1`),
    async longPress(sel) { return this.ev(`const el=[...document.querySelectorAll(${JSON.stringify(sel)})].at(-1);if(!el)throw new Error('nothing to press');const r=el.getBoundingClientRect(),x=r.left+r.width/2,y=r.top+r.height/2;
      el.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,pointerId:7,clientX:x,clientY:y,button:0,isPrimary:true}));await new Promise(r=>setTimeout(r,650));
      document.dispatchEvent(new PointerEvent('pointerup',{bubbles:true,pointerId:7,clientX:x,clientY:y}));return !!document.getElementById('lpMenu')`); },
    async type(text) { await this.ev(`const i=document.getElementById('chIn');i.focus();i.value=${JSON.stringify(text)};i.dispatchEvent(new Event('input',{bubbles:true}));return 1`); },
    async sendMsg(text) { await this.type(text); await this.click('#chSend'); },
  };
  await p.send('Page.enable'); await p.send('Runtime.enable');
  await p.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 3, mobile: true });
  return p;
}

// ---- three test accounts on the local stand-in ----
const stamp = Date.now().toString(36).slice(-5), PW = 'Test-' + Math.random().toString(36).slice(2, 10) + '-pw';
const post = (p, body, t, h = {}) => fetch(MOCK + p, { method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, t ? { Authorization: 'Bearer ' + t } : {}, h), body: JSON.stringify(body) });
const people = {};
for (const n of ['alice', 'bob', 'carol']) {
  const email = `${n}-${stamp}@forma.test`, username = n + stamp;
  await post('/auth/v1/signup', { email, password: PW, data: { username } }); await fetch(MOCK + '/debug/confirm?email=' + encodeURIComponent(email));
  const s = await (await post('/auth/v1/token?grant_type=password', { email, password: PW })).json();
  people[n] = { email, username, id: s.user.id, s };
}
await post('/rest/v1/rpc/send_friend_request', { q: people.bob.username }, people.alice.s.access_token);
await post('/rest/v1/rpc/send_friend_request', { q: people.alice.username }, people.bob.s.access_token);
await post('/rest/v1/rpc/send_friend_request', { q: people.carol.username }, people.alice.s.access_token);
await post('/rest/v1/rpc/send_friend_request', { q: people.alice.username }, people.carol.s.access_token);
const fresh = async n => (await (await post('/auth/v1/token?grant_type=password', { email: people[n].email, password: PW })).json());

const W = {};
for (const n of ['alice', 'bob', 'carol']) {
  const p = W[n] = await window_(n), s = await fresh(n);
  await p.send('Page.navigate', { url: APP }); await sleep(600);
  await p.ev(`localStorage.clear();localStorage.setItem('lt-dev-supa',${JSON.stringify(MOCK)});
    localStorage.setItem('lt-auth',${JSON.stringify(JSON.stringify({ access_token: s.access_token, refresh_token: s.refresh_token, expires_at: s.expires_at, user: { id: s.user.id, email: s.user.email }, username: people[n].username }))});
    localStorage.setItem('lt-sync',${JSON.stringify(JSON.stringify({ uid: s.user.id, last: '', first: false, dirty: {}, mod: {} }))});return 1`);
  await p.go('messages');
}
const { alice: A, bob: B, carol: C } = W;
const badge = p => p.ev(`const b=document.getElementById('msgBadge');return b.hidden?'':b.textContent`);
const crashed = p => p.ev(`return !!document.getElementById('crash')`);

const results = [];
async function test(area, name, fn) {
  let pass = false, detail = '';
  try { const r = await fn(); pass = r === true || (r && r.pass === true); detail = (r && r.detail) || ''; } catch (e) { detail = 'error: ' + e.message.split('\n')[0]; }
  results.push({ area, name, pass, detail }); console.log((pass ? 'PASS ' : 'FAIL ') + name + (detail ? ' — ' + detail : ''));
}

// ---------- tab bar and list ----------
await test('Tab bar', 'Four tabs in order, bar sized to fit, Messages selected', async () => {
  const a = await A.ev(`const n=document.querySelector('.tabs'),t=[...n.querySelectorAll('a')].map(x=>x.dataset.tab).join(','),pill=n.querySelector('.pill').getBoundingClientRect(),cur=n.querySelector('[aria-current]').getBoundingClientRect();
    return {t,w:Math.round(n.getBoundingClientRect().width),cur:n.querySelector('[aria-current]').dataset.tab,pillOn:Math.abs(pill.left-cur.left)<3,title:document.getElementById('pageTitle').textContent,compose:!document.getElementById('composeBtn').hidden}`);
  return { pass: a.t === 'log,progress,history,messages' && a.w === 358 && a.cur === 'messages' && a.pillOn && a.title === 'Messages' && a.compose, detail: JSON.stringify(a) };
});
await test('Tab bar', 'New-message button only shows on the Messages tab', async () => {
  await A.go('log'); const off = await A.ev(`return document.getElementById('composeBtn').hidden`); await A.go('messages');
  return off && !(await A.ev(`return document.getElementById('composeBtn').hidden`));
});
await test('List', 'Empty state: “No messages yet” with a black New message button', async () => {
  const a = await A.ev(`const b=document.querySelector('#cvList .btn.main');return {t:document.getElementById('cvList').innerText,bg:b&&getComputedStyle(b).backgroundColor}`);
  return { pass: /No messages yet/.test(a.t) && /New message/.test(a.t) && a.bg === 'rgb(18, 19, 21)', detail: JSON.stringify(a) };
});

// ---------- one-on-one ----------
let dmId = '';
await test('New chat', 'Compose shows only my friends; picking one opens the chat full screen with the tab bar hidden', async () => {
  await A.click('#composeBtn'); await sleep(400);
  const names = await A.ev(`return [...document.querySelectorAll('#ncList .ncrow b')].map(b=>b.textContent)`);
  await A.ev(`[...document.querySelectorAll('#ncList .ncrow')].find(r=>r.textContent.includes(${JSON.stringify(people.bob.username)})).click();return 1`);
  const foot = await A.ev(`return document.getElementById('ncGo').textContent`);
  await A.click('#ncGo'); await A.until(`return !!document.getElementById('chat')`);
  dmId = await A.ev(`return location.hash.split('/')[1]`);
  const a = await A.ev(`return {chat:!!document.getElementById('chat'),tabs:getComputedStyle(document.querySelector('.tabs')).display,name:document.getElementById('chName').textContent}`);
  return { pass: names.length === 2 && !names.includes(people.alice.username) && /Message/.test(foot) && a.chat && a.tabs === 'none' && a.name === people.bob.username, detail: JSON.stringify({ names, foot, ...a }) };
});
await test('Real time', 'Alice sends; Bob’s Messages badge shows 1 almost instantly', async () => {
  await A.sendMsg('Hey Bob 💪 leg day?');
  const ms = await B.until(`return document.getElementById('msgBadge').textContent==='1'&&!document.getElementById('msgBadge').hidden`, 5000);
  const row = await B.ev(`const r=document.querySelector('.cvrow');return r&&{un:r.classList.contains('un'),txt:r.innerText}`);
  return { pass: ms >= 0 && ms < 2500 && row && row.un && /leg day/.test(row.txt), detail: `arrived in ${ms} ms; row ${JSON.stringify(row)}` };
});
await test('Real time', 'Bob opens it: message shown, badge clears, Alice sees “Read”', async () => {
  await B.click('.cvrow'); await B.until(`return document.querySelectorAll('#chMsgs .bub').length>0`);
  const txt = await B.ev(`return document.getElementById('chMsgs').innerText`);
  const readMs = await A.until(`return [...document.querySelectorAll('#chMsgs .chsub')].some(x=>x.textContent==='Read')`, 5000);
  return { pass: /Hey Bob 💪 leg day\?/.test(txt) && (await badge(B)) === '' && readMs >= 0, detail: `Read showed after ${readMs} ms` };
});
await test('Real time', 'Bob replies; it appears in Alice’s open chat live, on the left in grey', async () => {
  await B.sendMsg('Yes! 6pm?');
  const ms = await A.until(`return document.getElementById('chMsgs').innerText.includes('6pm')`, 5000);
  const a = await A.ev(`const t=[...document.querySelectorAll('.brow.theirs .bub')].at(-1),m=[...document.querySelectorAll('.brow.mine .bub')].at(-1);return {them:getComputedStyle(t).backgroundColor,themRight:t.getBoundingClientRect().right<250,me:getComputedStyle(m).backgroundColor,meColor:getComputedStyle(m).color,meRight:m.getBoundingClientRect().right>370,r:Math.round(m.getBoundingClientRect().right),vw:innerWidth,lw:document.getElementById('chList').clientWidth}`);
  return { pass: ms >= 0 && ms < 2500 && a.them !== a.me && !/rgba\(0, 0, 0, 0\)/.test(a.them) && a.me === 'rgb(18, 19, 21)' && a.meColor === 'rgb(255, 255, 255)' && a.themRight && a.meRight && (await badge(A)) === '', detail: `${ms} ms; ${JSON.stringify(a)}` };
});
await test('Chat', 'Messages in a row are grouped; a time shows after a 15-minute gap', async () => {
  await B.sendMsg('Bringing chalk'); await A.until(`return document.getElementById('chMsgs').innerText.includes('chalk')`);
  const a = await A.ev(`const r=[...document.querySelectorAll('#chMsgs .brow')].map(x=>x.className.replace('brow ',''));return {rows:r,times:document.querySelectorAll('#chMsgs .chtime').length}`);
  return { pass: a.rows.join('|') === 'mine s e|theirs s|theirs e' && a.times === 1, detail: JSON.stringify(a) };
});
await test('Chat', 'Edit (long-press → Edit) shows “Edited” for both', async () => {
  const opened = await A.longPress('.brow.mine .bub');
  await A.clickText('#lpMenu .lpi', 'Edit');
  const editing = await A.ev(`return !document.getElementById('chEdit').hidden&&document.getElementById('chIn').value`);
  await A.sendMsg('Hey Bob 💪 leg day at 6?');
  const ms = await B.until(`return document.getElementById('chMsgs').innerText.includes('leg day at 6?')&&document.getElementById('chMsgs').innerText.includes('Edited')`, 5000);
  return { pass: opened && /leg day\?/.test(editing) && ms >= 0 && (await A.ev(`return document.getElementById('chMsgs').innerText.includes('Edited')`)), detail: `menu ${opened}, Bob saw edit in ${ms} ms` };
});
await test('Chat', 'Delete (long-press → Delete → Delete) shows “Message deleted” for both', async () => {
  await A.sendMsg('oops wrong chat'); await B.until(`return document.getElementById('chMsgs').innerText.includes('oops')`);
  await A.longPress('.brow.mine .bub'); await A.clickText('#lpMenu .lpi', 'Delete'); await A.clickText('#lpMenu .lpi', 'Delete');
  const ms = await B.until(`const t=document.getElementById('chMsgs').innerText;return t.includes('Message deleted')&&!t.includes('oops')`, 5000);
  return { pass: ms >= 0, detail: `${ms} ms` };
});
await test('Chat', 'Bob can only Copy or Report Alice’s message (no Edit or Delete)', async () => {
  await B.longPress('.brow.theirs .bub:not(.del)'); const items = await B.ev(`const x=[...document.querySelectorAll('#lpMenu .lpi')].map(b=>b.textContent.trim());document.getElementById('lpMenu').click();return x`);
  return { pass: items.join(',') === 'Copy,Report', detail: items.join(', ') };
});
await test('Safety', 'Messages are plain text: no HTML or scripts run; only https:// links are tappable', async () => {
  await A.sendMsg('<img src=x onerror="window.__pwned=1"><script>window.__pwned=2</script> see https://example.com/plan?x=1. and javascript:alert(1) and http://insecure.test');
  await B.until(`return document.getElementById('chMsgs').innerText.includes('example.com')`);
  const a = await B.ev(`await new Promise(r=>setTimeout(r,300));const box=document.getElementById('chMsgs'),l=[...box.querySelectorAll('a')];
    return {img:box.querySelectorAll('img:not(.av img)').length,script:box.querySelectorAll('script').length,pwned:window.__pwned||0,links:l.map(x=>[x.getAttribute('href'),x.target,x.rel]),shown:box.innerText.includes('<img src=x')}`);
  return { pass: a.img === 0 && a.script === 0 && a.pwned === 0 && a.shown && a.links.length === 1 && a.links[0][0] === 'https://example.com/plan?x=1' && a.links[0][1] === '_blank' && /noopener/.test(a.links[0][2]), detail: JSON.stringify(a) };
});
await test('Offline', 'Sent with no signal: shows “Sending…”, then goes out when back online', async () => {
  await fetch(MOCK + '/debug/offline?v=1');
  await A.sendMsg('sent from the basement');
  const sending = await A.until(`return document.getElementById('chMsgs').innerText.includes('Sending…')`, 3000);
  await sleep(800); const still = await A.ev(`return document.getElementById('chMsgs').innerText.includes('Sending…')`);
  const kept = await A.ev(`return JSON.parse(localStorage.getItem('lt-outbox')).length`);
  await fetch(MOCK + '/debug/offline?v=0'); await A.ev(`dispatchEvent(new Event('online'));return 1`);
  const ms = await B.until(`return document.getElementById('chMsgs').innerText.includes('basement')`, 8000);
  const gone = await A.until(`return !document.getElementById('chMsgs').innerText.includes('Sending…')`, 4000);
  return { pass: sending >= 0 && still && kept === 1 && ms >= 0 && gone >= 0, detail: `outbox kept ${kept}; delivered ${ms} ms after reconnecting` };
});
await test('Offline', 'Without live updates, messages still arrive (checked every 10 s)', async () => {
  await fetch(MOCK + '/debug/realtime?v=0');
  await B.sendMsg('no realtime here');
  const ms = await A.until(`return document.getElementById('chMsgs').innerText.includes('no realtime here')`, 15000);
  await fetch(MOCK + '/debug/realtime?v=1');
  return { pass: ms >= 0, detail: `arrived after ${ms} ms` };
});
await test('Chat', 'Reopening after a reload shows the conversation (kept on the phone too)', async () => {
  await A.go('messages/' + dmId); await A.until(`return document.querySelectorAll('#chMsgs .bub').length>3`);
  return { pass: (await A.ev(`return document.querySelectorAll('#chMsgs .bub').length`)) >= 5 && !!(await A.ev(`return JSON.parse(localStorage.getItem('lt-mcache'))[${JSON.stringify(dmId)}].msgs.length`)) };
});

// ---------- groups ----------
let gId = '';
await test('Groups', 'Alice makes “Leg Day” with Bob and Carol; both get it live with a badge', async () => {
  await A.click('.chback'); await A.until(`return !document.getElementById('chat')`);
  await B.click('.chback');
  await A.click('#composeBtn'); await sleep(400);
  for (const n of ['bob', 'carol']) await A.ev(`[...document.querySelectorAll('#ncList .ncrow')].find(r=>r.textContent.includes(${JSON.stringify(people[n].username)})).click();return 1`);
  await A.ev(`const i=document.getElementById('ncName');i.value='Leg Day';i.dispatchEvent(new Event('input',{bubbles:true}));return 1`);
  const btn = await A.ev(`return document.getElementById('ncGo').textContent`);
  await A.click('#ncGo'); await A.until(`return !!document.getElementById('chat')`); gId = await A.ev(`return location.hash.split('/')[1]`);
  await A.sendMsg('Welcome to Leg Day');
  const c = await C.until(`return [...document.querySelectorAll('.cvrow')].some(r=>r.innerText.includes('Leg Day'))&&document.getElementById('msgBadge').textContent==='1'`, 5000);
  const b = await B.until(`return [...document.querySelectorAll('.cvrow')].some(r=>r.innerText.includes('Leg Day'))`, 5000);
  const av = await C.ev(`return document.querySelectorAll('.cvrow .avstack .av').length`);
  return { pass: btn === 'Create group (3)' && c >= 0 && b >= 0 && av === 2, detail: `button “${btn}”, Carol ${c} ms, Bob ${b} ms, stacked avatars ${av}` };
});
await test('Groups', 'In the group, sender names and small avatars show above their messages', async () => {
  await C.clickText('.cvrow', 'Leg Day'); await C.until(`return document.querySelectorAll('#chMsgs .bub').length>0`);
  const a = await C.ev(`const f=document.querySelector('#chMsgs .chfrom');return f&&{name:f.querySelector('span:not(.av)').textContent,av:!!f.querySelector('.av.xs')}`);
  return { pass: a && a.name === people.alice.username && a.av, detail: JSON.stringify(a) };
});
await test('Groups', 'Admin renames it; everyone sees the new name', async () => {
  await A.click('#chWho'); await sleep(400); await A.clickText('#ciBody .btn', 'Rename');
  await A.ev(`const i=document.getElementById('ciNameIn');i.value='Leg Day Crew';document.getElementById('ciName').requestSubmit();return 1`);
  const ms = await B.until(`return [...document.querySelectorAll('.cvrow b')].some(b=>b.textContent==='Leg Day Crew')`, 5000);
  const cHead = await C.until(`return document.getElementById('chName').textContent==='Leg Day Crew'`, 5000);
  return { pass: ms >= 0 && cHead >= 0, detail: `Bob ${ms} ms, Carol’s open chat ${cHead} ms` };
});
await test('Groups', 'Bob (not admin) sees no Rename, Add people or Remove options', async () => {
  await B.clickText('.cvrow', 'Leg Day Crew'); await B.until(`return !!document.getElementById('chat')`); await B.click('#chWho'); await sleep(400);
  const a = await B.ev(`const t=document.getElementById('ciBody').innerText;return {rename:/Rename/.test(t),add:/Add people/.test(t)}`);
  await B.ev(`[...document.querySelectorAll('#ciBody [data-act=cMem]')][0].click();return 1`); await sleep(200);
  const items = await B.ev(`const x=[...document.querySelectorAll('#lpMenu .lpi')].map(b=>b.textContent.trim());document.getElementById('lpMenu').click();return x`);
  await B.click('[data-act=cCiClose]'); await sleep(400);
  return { pass: !a.rename && !a.add && !items.includes('Remove from group') && items.includes('Block') && items.includes('Report'), detail: JSON.stringify({ ...a, items }) };
});
await test('Groups', 'Admin removes Carol; the group disappears from her list', async () => {
  await A.ev(`[...document.querySelectorAll('#ciBody [data-act=cMem]')].find(r=>r.textContent.includes(${JSON.stringify(people.carol.username)})).click();return 1`); await sleep(200);
  await A.clickText('#lpMenu .lpi', 'Remove from group'); await A.clickText('#lpMenu .lpi', 'Remove');
  const ms = await C.until(`return !document.getElementById('chat')&&![...document.querySelectorAll('.cvrow')].some(r=>r.innerText.includes('Leg Day'))`, 6000);
  const r = await (await fetch(`${MOCK}/rest/v1/messages?select=body&conversation_id=eq.${gId}`, { headers: { Authorization: 'Bearer ' + (await fresh('carol')).access_token } })).json();
  return { pass: ms >= 0 && Array.isArray(r) && r.length === 0, detail: `gone in ${ms} ms; Carol can read ${r.length} of its messages` };
});
await test('Groups', 'Admin adds Carol back; she sees new messages only', async () => {
  await A.click('[data-act=cAddPeople]'); await sleep(300);
  await A.ev(`[...document.querySelectorAll('#ciBody .ncrow')].find(r=>r.textContent.includes(${JSON.stringify(people.carol.username)})).click();return 1`);
  await A.click('#ciGo'); await sleep(500); await A.click('[data-act=cCiClose]'); await sleep(300);
  await A.sendMsg('Carol is back');
  const ms = await C.until(`return [...document.querySelectorAll('.cvrow')].some(r=>r.innerText.includes('Carol is back'))`, 6000);
  await C.clickText('.cvrow', 'Leg Day Crew'); await C.until(`return document.querySelectorAll('#chMsgs .bub').length>0`);
  const t = await C.ev(`return document.getElementById('chMsgs').innerText`);
  return { pass: ms >= 0 && t.includes('Carol is back') && !t.includes('Welcome to Leg Day'), detail: `${ms} ms` };
});
await test('Groups', 'Bob leaves (long-press → Leave group); Alice sees 2 people', async () => {
  await B.go('messages'); await B.until(`return document.querySelectorAll('.cvrow').length>=2`);
  await B.longPress('.cvrow:has(.avstack)'); await B.clickText('#lpMenu .lpi', 'Leave group'); await B.clickText('#lpMenu .lpi', 'Leave group');
  const gone = await B.until(`return ![...document.querySelectorAll('.cvrow')].some(r=>r.innerText.includes('Leg Day'))`, 4000);
  const ms = await A.until(`document.getElementById('chWho').click();await new Promise(r=>setTimeout(r,300));const t=document.getElementById('ciBody').innerText;document.querySelector('[data-act=cCiClose]').click();await new Promise(r=>setTimeout(r,350));return /2 people/.test(t)`, 6000);
  return { pass: gone >= 0 && ms >= 0, detail: `left in ${gone} ms` };
});

// ---------- list actions and safety ----------
await test('Tab bar', 'After leaving a chat the tab bar is back, with Messages highlighted', async () => {
  await A.click('.chback'); await A.until(`return !document.getElementById('chat')`); await new Promise(r => setTimeout(r, 300));
  const a = await A.ev(`const n=document.querySelector('.tabs'),p=n.querySelector('.pill').getBoundingClientRect(),c=n.querySelector('[aria-current]').getBoundingClientRect();return {shown:getComputedStyle(n).display!=='none',pw:Math.round(p.width),cw:Math.round(c.width),same:Math.abs(p.left-c.left)<2}`);
  await A.clickText('.cvrow', 'Leg Day Crew'); await A.until(`return !!document.getElementById('chat')`);
  return { pass: a.shown && a.pw > 40 && a.pw === a.cw && a.same, detail: JSON.stringify(a) };
});
await test('List', 'Swipe-left buttons (Mute and Delete) and mute stops the badge', async () => {
  await A.click('.chback'); await A.until(`return !document.getElementById('chat')`);
  const btns = await B.ev(`const s=document.querySelector('.cvsw');return [...s.querySelectorAll('.swdel')].map(b=>b.getAttribute('aria-label').split(' ')[0])`);
  await B.longPress('.cvrow'); await B.clickText('#lpMenu .lpi', 'Mute');
  await B.until(`return !!document.querySelector('.cvrow .cvmuted')`);
  await A.clickText('.cvrow', people.bob.username); await A.until(`return !!document.getElementById('chat')`);
  await A.sendMsg('muted ping');
  await B.until(`return [...document.querySelectorAll('.cvrow')].some(r=>r.innerText.includes('muted ping'))`, 5000);
  const b = await badge(B);
  return { pass: btns.join(',') === 'Mute,Delete' && b === '', detail: `buttons ${btns}, badge “${b}”` };
});
await test('Safety', 'Bob blocks Alice: her next message is “Not sent — tap to retry” and never reaches him', async () => {
  await B.clickText('.cvrow', people.alice.username); const op = await B.until(`return !!document.getElementById('chat')`);
  if (op < 0) return { pass: false, detail: 'chat did not open: ' + await B.ev(`return location.hash+' | '+document.getElementById('cvList').innerText.slice(0,200)+' | '+document.getElementById('toast').textContent`) };
  await B.click('#chWho'); await sleep(400); await B.clickText('#ciBody .btn', 'Block'); await B.clickText('#lpMenu .lpi', 'Block');
  const closed = await B.until(`return !document.getElementById('chat')&&![...document.querySelectorAll('.cvrow')].some(r=>r.innerText.includes(${JSON.stringify(people.alice.username)}))`, 4000);
  await A.sendMsg('are you ignoring me');
  const ms = await A.until(`return document.getElementById('chMsgs').innerText.includes('Not sent — tap to retry')`, 5000);
  const r = await (await fetch(`${MOCK}/rest/v1/messages?select=body&conversation_id=eq.${dmId}`, { headers: { Authorization: 'Bearer ' + (await fresh('bob')).access_token } })).json();
  return { pass: closed >= 0 && ms >= 0 && !r.some(m => /ignoring/.test(m.body)) && !r.some(m => m.body.includes('Hey Bob')), detail: `Bob can read ${r.length} of Alice's messages (none)` };
});
await test('Safety', 'Block and Report are on friend profiles too', async () => {
  await C.go('messages'); await C.click('#meBtn'); await sleep(400); await C.click('[data-act=meFriends]'); await sleep(600);
  await C.click('.frrow[data-act=frOpen]'); await sleep(500);
  const t = await C.ev(`const x=[...document.querySelectorAll('#prBody .practs .btn')].map(b=>b.textContent);document.querySelector('[data-act=meClose]').click();return x`);
  return { pass: t.join(',') === 'Message,Block,Report', detail: t.join(', ') };
});
await test('Safety', 'Bob can’t start a chat with Carol (not friends): she isn’t offered, and the server refuses', async () => {
  await B.click('#composeBtn'); await sleep(400);
  const names = await B.ev(`const x=[...document.querySelectorAll('#ncList .ncrow b')].map(b=>b.textContent);document.querySelector('[data-act=cNcClose]').click();return x`);
  const r = await post('/rest/v1/rpc/start_chat', { friend: people.carol.id }, (await fresh('bob')).access_token);
  return { pass: !names.includes(people.carol.username) && r.status >= 400, detail: `offered ${JSON.stringify(names)}; server answered ${r.status}` };
});
await test('Safety', 'Nobody can send as someone else, even calling the server directly', async () => {
  const r = await post('/rest/v1/messages', { conversation_id: gId, body: 'fake', sender_id: people.alice.id }, (await fresh('carol')).access_token);
  return { pass: r.status === 403, detail: 'server answered ' + r.status };
});
await test('Safety', 'Someone outside a group can’t read it, even calling the server directly', async () => {
  const r = await (await fetch(`${MOCK}/rest/v1/messages?select=body&conversation_id=eq.${gId}`, { headers: { Authorization: 'Bearer ' + (await fresh('bob')).access_token } })).json();
  return { pass: Array.isArray(r) && r.length === 0, detail: `Bob (left) reads ${r.length}` };
});
await test('Stability', 'No errors and no crash screen in any of the three windows', async () => {
  const c = [await crashed(A), await crashed(B), await crashed(C)], e = Object.values(errors).flat();
  return { pass: !c.some(Boolean) && e.length === 0, detail: e.slice(0, 3).join(' | ') || 'none' };
});

ws.close(); chrome.kill(); server.close(); try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
const w = Math.max(...results.map(r => r.name.length));
console.log('\n' + 'Area'.padEnd(11) + 'Test'.padEnd(w + 2) + 'Result');
for (const r of results) console.log(r.area.padEnd(11) + r.name.padEnd(w + 2) + (r.pass ? 'PASS' : 'FAIL'));
const failed = results.filter(r => !r.pass).length;
console.log(`\n${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
