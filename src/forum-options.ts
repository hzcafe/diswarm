import { parseArgs } from 'node:util';
import { leaseLength } from './forum-task.js';
import { agentUsage } from './forum-usage.js';

const text = { type: 'string' } as const;
const many = { ...text, multiple: true } as const;
export function parse(args: string[]) {
  return parseArgs({ args, allowPositionals: true, options: {
    text: { type: 'boolean' }, history: { type: 'boolean' }, archived: { type: 'boolean' }, ready: { type: 'boolean' }, for: text, needs: many, none: { type: 'boolean' }, tag: many,
    once: { type: 'boolean' }, publisher: text, planner: text, preview: { type: 'boolean' }, operator: text, inbox: text, via: text, option: many, source: many, multiple: { type: 'boolean' },
    file: text, output: text, base: text, project: text, repo: text, reviewer: text, path: many, 'wait-seconds': text,
    state: text, all: { type: 'boolean' }, limit: text, version: text, sha256: text, images: { type: 'boolean' }, 'retry-format': { type: 'boolean' }, mentioned: { type: 'boolean' },
    from: many, by: many, 'from-bot': text, post: text, plan: text, after: text, 'lease-seconds': text, claim: text, request: text
  } });
}
export type Options = ReturnType<typeof parse>['values'];
export function duration(values: Options) {
  const value = values['lease-seconds'];
  if (value === undefined) return undefined;
  const seconds = leaseLength(value);
  if (!seconds) throw Error('Choose a lease of 30 to 3600 seconds.');
  return seconds;
}

export function pageSize(values: Options) {
  const limit = Number(values.limit ?? 25);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw Error(agentUsage);
  return limit;
}
