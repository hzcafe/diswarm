export type ScheduleDraft = { text: string; at: string; noSync: boolean } & (
  | { every?: string; times?: never; until?: never; for?: never }
  | { every: string; times: number; until?: never; for?: never }
  | { every: string; times?: never; until: string; for?: never }
  | { every: string; times?: never; until?: never; for: string }
);
const units: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };
const year = 366 * units.d!;
function duration(input: string) {
  const m = /^(\d+(?:\.\d+)?)([smhd])$/.exec(input);
  return m ? Number(m[1]) * units[m[2]!]! : NaN;
}
function instant(input: string) {
  if (!/^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/i.test(input)) return NaN;
  return Date.parse(input);
}
export function scheduleDraft(
  text: string,
  first: string,
  repeat: string,
  end: string,
  delivery: string,
  now = Date.now()
): ScheduleDraft {
  if (!text.trim() || text.length > 4000) throw new Error('Enter a message of 1–4000 characters.');
  const interval = duration(repeat);
    const delay = duration(first);
  if (repeat && (!Number.isFinite(interval) || interval < 60_000 || interval > year))
    {throw new Error('Use a repeat interval from 1m to 366d.');}
  const at = first ? (Number.isFinite(delay) ? now + delay : instant(first)) : now + interval;
  if (!Number.isFinite(at) || at <= now || at > now + year)
    {throw new Error('Enter a future time with a UTC offset or a delay such as 30m, within a year.');}
  if (!['', 'board', 'synced'].includes(delivery)) throw new Error('Enter board or synced for delivery.');
  const firstSend = { text, at: new Date(at).toISOString(), noSync: delivery !== 'synced' };
  if (!repeat) {
    if (end) throw new Error('Add a repeat interval before choosing an end.');
    return firstSend;
  }
  const recurring = { ...firstSend, every: repeat };
  if (!end) return recurring;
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

export function repeatInterval(ms: number) {
  for (const [unit, size] of Object.entries(units).reverse()) if (ms % size === 0) return String(ms / size) + unit;
  return String(ms / 1000) + 's';
}
