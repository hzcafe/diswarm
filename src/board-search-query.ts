export type SearchSort = 'newest' | 'oldest' | 'relevance';
export interface SearchQuery {
  text: string;
  sort: SearchSort;
}
export interface SearchPosition {
  through: number;
  at: number;
  entry: number;
  score: number;
  clock: number;
}

export function searchQuery(text: unknown, sort: unknown = 'newest'): SearchQuery {
  if (typeof text !== 'string' || !text.trim() || text.length > 500)
    {throw new Error('Supply a Board search of 1–500 characters.');}
  if (sort !== 'newest' && sort !== 'oldest' && sort !== 'relevance')
    {throw new Error('Choose newest, oldest or relevance.');}
  return { text: text.trim(), sort };
}

const day = 86_400_000;
const ages = new Map([['h', 3_600_000], ['d', day], ['w', 7 * day]]);
const badDate = () => new Error('Use a UTC date, today, yesterday, or a relative age such as 7d.');
function calendarDay(value: string) {
  const start = Date.parse(value + 'T00:00:00Z');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(start) || new Date(start).toISOString().slice(0, 10) !== value)
    {throw badDate();}
  return start;
}
function date(value: string, clock: number) {
  const [, amount, unit = ''] = /^(\d{1,5})([hdw])$/.exec(value) ?? [];
  const age = ages.get(unit);
  if (amount !== undefined && age !== undefined) return clock - Number(amount) * age;
  const today = Math.floor(clock / day) * day;
  if (value === 'yesterday') return today - day;
  return value === 'today' ? today : calendarDay(value);
}

function flag(options: Record<string, string>, message: string) {
  const values = new Map(Object.entries(options));
  return (name: string) => {
    const sql = values.get(name);
    if (!sql) throw new Error(message);
    return sql;
  };
}
const flags = new Map(Object.entries({
  is: flag({ root: 'd.isRoot=1', reply: 'd.isRoot=0', edited: '(d.revision!=d.entry OR d.edited=1)' },
    'Use is:root, is:reply or is:edited.'),
  by: flag({
    agent: "(d.actor LIKE 'agent:%' OR d.actor LIKE 'swarm:%')", person: "d.actor LIKE 'discord:%'", local: "d.actor LIKE 'local:%'" },
    'Use by:person, by:agent or by:local.'),
  has: flag({
    file: "d.files!='[]'", link: "(instr(lower(d.body),'http://')>0 OR instr(lower(d.body),'https://')>0)", mention: "d.mentions!='[]'" },
    'Use has:file, has:link, has:mention or has:replies.')
}));

type Compiler = {
  clock: number; terms: string[]; bindings: Array<string | number>; conditions: string[];
  replies: boolean; channel: boolean;
};
const add = (c: Compiler, sql: string, ...args: Array<number | string>) => {
  c.conditions.push(sql);
  c.bindings.push(...args);
};
function addDate(c: Compiler, op: string, value: string) {
  const instant = date(value, c.clock);
  const start = op === 'on' ? Math.floor(instant / day) * day : instant;
  if (op !== 'before') add(c, 'd.at>=?', start);
  if (op !== 'after') add(c, 'd.at<?', start + (op === 'on' ? day : 0));
}
function addMention(c: Compiler, value: string) {
  const id = value.replace(/^(?:discord:|<@!?)(\d+)>?$/, '$1');
  if (!/^\d{1,20}$/.test(id)) throw new Error('Use a Discord member ID with to: or mentions:.');
  add(c, 'EXISTS (SELECT 1 FROM json_each(d.mentions) WHERE value=?)', id);
}
const operators = new Map<string, (c: Compiler, value: string, op: string) => void>([
  ['from', (c, value) => { add(c, 'd.actor=?', value); }],
  ['in', (c, value) => {
    c.channel = true;
    add(c, 'scope.channel=?', value.replace(/^<#(\d+)>$/, '$1'));
  }],
  ['to', addMention], ['mentions', addMention],
  ['before', (c, value, op) => { addDate(c, op, value); }],
  ['after', (c, value, op) => { addDate(c, op, value); }],
  ['on', (c, value, op) => { addDate(c, op, value); }]
]);

function addTerm(c: Compiler, match: RegExpMatchArray) {
  const [whole, , , phrase] = match;
  const words = (phrase ?? whole).match(/[\p{L}\p{N}\p{M}]+/gu);
  if (words?.length) c.terms.push('"' + words.join(' ') + '"' + (phrase === undefined ? '*' : ''));
}

function addToken(c: Compiler, match: RegExpMatchArray) {
  const op = match[1]?.toLowerCase() ?? ''; const value = (match[2] ?? '').replace(/^"|"$/g, '');
  const operator = operators.get(op);
  const expression = flags.get(op);
  if (operator) operator(c, value, op);
  else if (op === 'has' && value === 'replies') c.replies = true;
  else if (expression) add(c, expression(value));
  else addTerm(c, match);
}

export function compileSearch(query: SearchQuery, position?: SearchPosition) {
  const clock = position?.clock ?? Date.now();
  const c: Compiler = { clock, terms: [], bindings: [], conditions: [], replies: false, channel: false };
  for (const match of query.text.matchAll(/(?:([a-z]+):("[^"]*"|\S+)|"([^"]*)"|(\S+))/gi)) addToken(c, match);
  const fts = c.terms.join(' AND ');
  if (fts) add(c, 'board_search_fts MATCH ?', fts);
  if (!c.conditions.length && !c.replies) throw new Error('Supply a word, quoted phrase or search filter.');
  return { sort: query.sort, position, clock, bindings: c.bindings, channel: c.channel, replies: c.replies, fts,
    where: c.conditions.map(sql => ' AND ' + sql).join(''),
    ftsJoin: fts ? ' JOIN board_search_fts ON board_search_fts.rowid=d.entry ' : ' ' };
}
export type Search = ReturnType<typeof compileSearch>;
