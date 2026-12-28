const day = 86_400_000;

function utcTimestamp(value: string) {
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,3}))?Z$/.exec(value);
  if (!match) return NaN;
  const normalized = match[1] + '.' + (match[2] ?? '').padEnd(3, '0') + 'Z';
  const time = Date.parse(normalized);
  return Number.isFinite(time) && new Date(time).toISOString() === normalized ? time : NaN;
}

export function analyticsCommandWindow(args: string[], defaultDays: number) {
  const [command, member, start, end] = args;
  if (!member || (args.length !== 2 && args.length !== 4))
    {throw new Error('Use board ' + command + ' OPERATOR_ID [FROM_UTC TO_UTC].');}
  const now = Date.now();
  return {
    member,
    from: start === undefined ? now - defaultDays * day : utcTimestamp(start),
    to: end === undefined ? now : utcTimestamp(end)
  };
}

export function checkAnalyticsWindow(from: number, to: number) {
  if (
    !Number.isSafeInteger(from) ||
    !Number.isSafeInteger(to) ||
    from < 0 ||
    to <= from ||
    to > 253402300800000 ||
    to - from > 365 * day
  )
    {throw new Error('Choose a UTC window up to 365 days with the start before the end.');}
}
