// The JSON shape is also the wire format for task plans, saved queue views and request receipts.
export type Labels = Record<string, string>;
export type LabelEdits = Record<string, string | null>;
export type LabelFilter = Record<string, string[]>;
export interface TaskFilter { labels?: LabelFilter; state?: string; by?: string; assignee?: string; post?: string }
const inherited = new Set([...Object.getOwnPropertyNames(Object.prototype),'prototype']);
function keyOf(key: string, write: boolean) {
  if (!/^[a-z0-9][a-z0-9_.-]{0,63}$/.test(key) || inherited.has(key)) throw new Error('Invalid label key: '+key);
  if (write && key.startsWith('board.')) throw new Error('Labels under board. are reserved. Use a task transition for board.task.');
  return key;
}
function valueOf(value: unknown) {
  if (typeof value !== 'string' || value.length > 256 || /[\p{Cc}\p{Cs}]/u.test(value)) throw new Error('Label values allow up to 256 characters without control characters');
  return value;
}
function entries(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Supply a label object');
  return Object.entries(value).toSorted(([a],[b])=>a<b?-1:a>b?1:0);
}
export function planLabels(value: unknown): Labels {
  return Object.fromEntries(entries(value).map(([key,v])=>[keyOf(key,true),valueOf(v)]));
}
function pair(raw: string) {
  const at = raw.indexOf('=');
  if (at < 1 || at === raw.length-1) throw new Error('Supply each label as key=value. Use unset to remove a label.');
  return [raw.slice(0,at),valueOf(raw.slice(at+1))] as const;
}
function strings(items: unknown): string[] {
  if (items === undefined) return [];
  if (!Array.isArray(items) || !items.every(x=>typeof x==='string')) throw new Error('Supply a list of label expressions');
  return items;
}
export function labelEdits(set?: unknown, unset?: unknown, condition = false): LabelEdits {
  const values = new Map<string,string|null>();
  const add = (key:string,value:string|null) => {
    keyOf(key,!condition);
    if (values.has(key) && values.get(key)!==value) throw new Error('Conflicting values for label '+key);
    values.set(key,value);
  };
  for (const raw of strings(set)) add(...pair(raw));
  for (const key of strings(unset)) add(key,null);
  return Object.fromEntries([...values].toSorted(([a],[b])=>a<b?-1:1));
}
export function labelFilters(set?: unknown): LabelFilter | undefined {
  const filters = new Map<string,Set<string>>();
  for (const raw of strings(set)) {
    const [k,v] = pair(raw);
    const key = keyOf(k,false);
    const values = filters.get(key) ?? new Set<string>();
    values.add(v); filters.set(key,values);
  }
  if (!filters.size) return undefined;
  return Object.fromEntries([...filters].toSorted(([a],[b])=>a<b?-1:1).map(([k,v])=>[k,[...v].toSorted()]));
}
export function checkExpectedLabels(before: Labels, expected: LabelEdits) {
  for (const [key,value] of Object.entries(expected)) {
    keyOf(key,false);
    if (value !== null) valueOf(value);
    if ((before[key] ?? null) !== value) throw new Error('The labels changed. Reopen the message and review its labels.');
  }
}
export function changedLabels(before: Labels, updates: LabelEdits): Labels {
  const result = {...before};
  for (const [key,value] of Object.entries(updates)) {
    keyOf(key,true);
    if (value === null) delete result[key];
    else result[key] = valueOf(value);
  }
  return result;
}

export interface LabelCommand {
  entry?: number;
  changes: LabelEdits;
  expected: LabelEdits;
}

export interface TaskFilterInput { labels?: unknown; state?: unknown; by?: unknown; assignee?: unknown; post?: unknown }
const filterFields = ['state','by','assignee','post'] as const;

export function taskFilter(input: TaskFilterInput): TaskFilter {
  const filter: TaskFilter = {};
  const conditions = labelFilters(input.labels);
  if (conditions) filter.labels = conditions;
  for (const field of filterFields) {
    const value = input[field];
    if (value === undefined) continue;
    if (typeof value !== 'string' || !value.trim() || value.length > 120) throw new Error('Invalid task filter '+field);
    filter[field] = value;
  }
  return filter;
}
