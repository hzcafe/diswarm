export type ScheduleDraft = { text: string; at: string; noSync: boolean } & (
  | { every?: string; times?: never; until?: never; for?: never }
  | { every: string; times: number; until?: never; for?: never }
  | { every: string; times?: never; until: string; for?: never }
  | { every: string; times?: never; until?: never; for: string }
);
export type ScheduleForm = { text: string; first: string; repeat: string; end: string; delivery: string };
const units = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 } as const;
const year = 366 * units.d;
const isUnit = (unit: string): unit is keyof typeof units => Object.hasOwn(units, unit);
function duration(input: string) {
  const [, amount, unit] = /^(\d+(?:\.\d+)?)([smhd])$/.exec(input) ?? [];
  return amount !== undefined && unit !== undefined && isUnit(unit) ? Number(amount) * units[unit] : NaN;
}
function instant(input: string) {
  if (!/^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/i.test(input)) return NaN;
  return Date.parse(input);
}
function firstSendAt(first: string, interval: number, now: number) {
  if (!first) return now + interval;
  const delay = duration(first);
  return Number.isFinite(delay) ? now + delay : instant(first);
}
function checkMessage(text: string, repeat: string, interval: number) {
  if (!text.trim() || text.length > 4000) throw new Error('Enter a message of 1–4000 characters.');
  if (repeat && (!Number.isFinite(interval) || interval < 60_000 || interval > year))
    {throw new Error('Use a repeat interval from 1m to 366d.');}
}
type Recurring = { text: string; at: string; noSync: boolean; every: string };
function scheduleEnd(recurring: Recurring, end: string, at: number, now: number): ScheduleDraft {
  if (/^\d+\s+sends?$/i.test(end)) {
    const count = Number(end.split(/\s/)[0]);
    if (!Number.isSafeInteger(count) || count < 1) throw new Error('Use a positive number of sends.');
    return { ...recurring, times: count };
  }
  if (end.startsWith('for ')) {
    const time = end.slice(4);
    const span = duration(time);
    if (!(span > 0) || at + span > now + year) throw new Error('Enter a repeat duration within a year.');
    return { ...recurring, for: time };
  }
  const until = instant(end.replace(/^until /, ''));
  if (!Number.isFinite(until) || until < at || until > now + year)
    {throw new Error('Use 3 sends, for 2d, or until a time with a UTC offset.');}
  return { ...recurring, until: new Date(until).toISOString() };
}
export function scheduleDraft(form: ScheduleForm, now = Date.now()): ScheduleDraft {
  const { text, first, repeat, end, delivery } = form;
  const interval = duration(repeat);
  checkMessage(text, repeat, interval);
  const at = firstSendAt(first, interval, now);
  if (!Number.isFinite(at) || at <= now || at > now + year)
    {throw new Error('Enter a future time with a UTC offset or a delay such as 30m, within a year.');}
  if (!['', 'board', 'synced'].includes(delivery)) throw new Error('Enter board or synced for delivery.');
  const firstSend = { text, at: new Date(at).toISOString(), noSync: delivery !== 'synced' };
  if (!repeat) {
    if (end) throw new Error('Add a repeat interval before choosing an end.');
    return firstSend;
  }
  const recurring = { ...firstSend, every: repeat };
  return end ? scheduleEnd(recurring, end, at, now) : recurring;
}

export function repeatInterval(ms: number) {
  for (const [unit, size] of Object.entries(units).toReversed()) if (ms % size === 0) return String(ms / size) + unit;
  return String(ms / 1000) + 's';
}
