import { parseArgs } from 'node:util';
import { leaseLength } from './forum-task.js';
import { agentUsage } from './forum-usage.js';

const text = { type: 'string' } as const;
const many = { ...text, multiple: true } as const;
function repeatable(command:string|undefined,scoped:boolean) {
  if (command==='adopt') return ['needs'];
  if (command==='create') return ['needs','tag'];
  if (command==='decisions') return ['by','from'];
  return scoped || command==='join' ? ['by','path'] : undefined;
}

export function parse(args: string[]) {
  const parsed = parseArgs({ args, tokens:true, allowPositionals: true, options: {
    minutes:text, usage:{type:'boolean'}, direct:{type:'boolean'}, pool:{type:'boolean'}, text: { type: 'boolean' }, history: { type: 'boolean' }, archived: { type: 'boolean' }, ready: { type: 'boolean' }, for: text, needs: many, none: { type: 'boolean' }, tag: many,
    'on-report': { type:'boolean' }, once: { type: 'boolean' }, publisher: text, join:text, planner: text, preview: { type: 'boolean' }, operator: text, inbox: text, via: text, option: many, source: many, multiple: { type: 'boolean' },
    file: text, check: text, output: text, base: text, project: text, repo: text, reviewer: text, path: many, 'wait-seconds': text,
    state: text, all: { type: 'boolean' }, limit: text, before: text, version: text, sha256: text, images: { type: 'boolean' }, 'retry-format': { type: 'boolean' }, mentioned: { type: 'boolean' }, 'plan-chat': { type: 'boolean' },
    from: many, by: many, 'from-bot': text, post: text, result:text, plan: text, after: text, 'lease-seconds': text, claim: text, request: text
  } });
  const { positionals, values } = parsed;
  const scoped = [values.join,values.result,values.direct].some(value=>value!==undefined);
  const repeat = repeatable(positionals[0],scoped);
  if (repeat) {
    const once = new Set<string>();
    for (const token of parsed.tokens) {
      if (token.kind !== 'option' || repeat.includes(token.name)) continue;
      if (once.has(token.name)) throw new Error('Supply --' + token.name + ' only once.');
      once.add(token.name);
    }
  }
  return { positionals, values };
}
export type Options = ReturnType<typeof parse>['values'];
export function duration(values: Options) {
  const value = values['lease-seconds'];
  if (value === undefined) return undefined;
  const seconds = leaseLength(value);
  if (!seconds) throw new Error('Choose a lease of 30 to 3600 seconds.');
  return seconds;
}

export function pageSize(values: Options) {
  const limit = Number(values.limit ?? 25);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error(agentUsage);
  return limit;
}
