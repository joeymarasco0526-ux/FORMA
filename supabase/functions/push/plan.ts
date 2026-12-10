// Decides which reminders are due for one device. No Supabase or Deno imports,
// so the same logic can be tested with plain Node.
export type Settings = { days: number[]; time: string; comeback: number; backup: boolean };
export type State = { next?: string; split?: string; last?: string; backup?: string };
export type Msg = { title: string; body: string; url: string; tag: string };
export type Due = { type: string; set: Record<string, string>; msg: Msg };

const DOW: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

export function localNow(now: Date, tz: string) {
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'short' }).formatToParts(now);
  } catch { return localNow(now, 'UTC'); }
  const g = (t: string) => parts.find(p => p.type === t)!.value;
  return { date: `${g('year')}-${g('month')}-${g('day')}`, mins: +g('hour') * 60 + +g('minute'), dow: DOW[g('weekday')] };
}

const dayNum = (s: string) => { const [y, m, d] = s.split('-').map(Number); return Date.UTC(y, m - 1, d) / 864e5; };
export const daysBetween = (a: string, b: string) => Math.round(dayNum(b) - dayNum(a));

// Reminders only go out in the 3 hours after the chosen time, so a late or
// missed run never sends a "5 PM" reminder at midnight.
export function plan(s: Settings, st: State, sent: Record<string, string>, tz: string, now: Date): Due[] {
  const L = localNow(now, tz);
  const [h, m] = String(s.time || '17:00').split(':').map(Number);
  const at = h * 60 + m;
  if (!(L.mins >= at && L.mins < at + 180)) return [];
  const out: Due[] = [];
  const gap = st.last ? daysBetween(st.last, L.date) : null;
  const trainDue = (s.days || []).includes(L.dow) && st.last !== L.date && sent.train !== L.date;
  const comebackDue = s.comeback > 0 && gap !== null && gap >= s.comeback && sent.comebackFor !== st.last;
  if (comebackDue) {
    out.push({ type: 'comeback', set: { comebackFor: st.last!, ...(trainDue ? { train: L.date } : {}) }, msg: {
      title: `${gap} days since your last workout`,
      body: st.next ? `${st.next} day is up next. Tap to start.` : 'Tap to log a workout.',
      url: '#log', tag: 'forma-train' } });
  } else if (trainDue) {
    out.push({ type: 'train', set: { train: L.date }, msg: {
      title: st.next ? `${st.next} day today` : 'Training day today',
      body: st.next ? `Your ${st.next} workout is ready. Tap to start.` : 'Tap to start your workout.',
      url: '#log', tag: 'forma-train' } });
  }
  const bgap = st.backup ? daysBetween(st.backup, L.date) : null;
  if (s.backup && L.dow === 0 && sent.backup !== L.date && (bgap === null || bgap >= 7)) {
    out.push({ type: 'backup', set: { backup: L.date }, msg: {
      title: 'Back up your workouts',
      body: bgap === null ? 'You haven’t saved a backup yet. Tap, then Export in Settings.' : `Last backup was ${bgap} days ago. Tap, then Export in Settings.`,
      url: '#settings', tag: 'forma-backup' } });
  }
  return out;
}

export function testMsg(st: State): Msg {
  return { title: st.next ? `${st.next} day today` : 'FORMA reminders are on', body: 'This is a test notification. Tap to open FORMA.', url: '#log', tag: 'forma-test' };
}
