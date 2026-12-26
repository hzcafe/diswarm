import type { LeaseControl } from './board.js';
import { z } from 'zod';
import { checked, commandRoute } from './validation.js';
import { searchQuery } from './board-search.js';
import { activityCommands, activityStream } from './board-activity-controls.js';
import { boardUsage, filesUsage } from './board-usage.js';

export { boardUsage, filesUsage };

const envelope = z.looseObject({ args: z.array(z.string()), profile: z.string().regex(/^[a-zA-Z0-9._-]{1,80}$/), request: z.string() });
export type BoardRequest = z.output<typeof envelope>;
const yes = z.literal(true); const boolean = z.boolean(); const text = z.string();
const positive = z.int().positive(); const seconds = positive.max(2147483);
const absolutePath = text.startsWith('/'); const nonempty = text.min(1); const revision = z.int().nonnegative();
const sequences = z.array(z.int());
const cursorCommands = new Set(['search', 'directory', 'space', ...activityCommands]);

const rawArgs = (raw: unknown): unknown[] =>
  raw && typeof raw === 'object' && 'args' in raw && Array.isArray(raw.args) ? raw.args : [];
const largeRequests: Record<string, number> = { 'picture set': 352, 'space register-schema': 96 };

function requestKiB(raw: unknown) {
  const [verb, subcommand] = rawArgs(raw);
  if (verb === 'plan' || verb === 'save-notes') return Infinity;
  const large = typeof verb === 'string' && typeof subcommand === 'string' ? largeRequests[verb + ' ' + subcommand] : undefined;
  return large ?? (verb === 'propose' ? 160 : 32);
}

export function boardEnvelope(body: string, bytes: number) {
  const raw: unknown = JSON.parse(body);
  if (bytes > 32 * 1024 && bytes > requestKiB(raw) * 1024) throw new Error('Board request exceeds 32 KiB');
  const request = envelope.safeParse(raw);
  if (!request.success) throw new Error('Invalid board request');
  return request.data;
}

export function listenerWaitTarget(action: string, subcommand?: string) {
  if (action === 'activity-wait') return 'Activity';
  if (action === 'chat-wait') return 'agent chat';
  if (action === 'dm' && subcommand === 'wait') return 'a Board DM';
  return undefined;
}

function option<T>(value: unknown, schema: z.ZodType<T>, error: string, allowed = true): T | undefined {
  if (value === undefined) return undefined;
  const result = schema.safeParse(value);
  if (!allowed || !result.success) throw new Error(error);
  return result.data;
}

const pageCursor = text.regex(/^[a-f0-9-]{36}$/);
const activityCheckpoint = text.regex(/^a1\.[a-z]{3,9}\.\d{1,16}\.[A-Za-z0-9_-]{43}$/);
export function activityCursor(action: string, raw: unknown) {
  return option(raw, activityStream(action) ? activityCheckpoint : pageCursor, 'Supply the Activity cursor from the previous response.');
}
const searchTerms = z.tuple([nonempty, text]);
export function searchOptions(body: BoardRequest) {
  const usage = 'Use board search TASK_ID|all "query" [--sort ORDER] [--cursor TOKEN].';
  const [id, raw] = checked(searchTerms, body.args.slice(1), usage);
  const cursor = option(body.cursor, pageCursor, usage);
  return { id, cursor, query: searchQuery(raw, body.sort) };
}

function checkFilterFlags(body: BoardRequest, action: string) {
  if ((body.sort !== undefined && action !== 'search') || (body.cursor !== undefined && !cursorCommands.has(action)))
    {throw new Error('Use --sort with search and --cursor with search, directory, Activity or named Boards.');}
}

function waitOptions(body: BoardRequest, action: string, subcommand?: string) {
  const waitForDrain = option(body.waitForDrain, yes, 'Use drain --wait to wait for current workers.', action === 'drain');
  const waitForWork = option(body.waitForWork, boolean, 'Use --wait with claim --ready', action === 'claim-ready');
  const waitSeconds = option(body.waitSeconds, seconds,
    'Use a positive --wait-seconds with claim --ready, activity-wait, chat-wait or dm wait (up to 2147483 seconds)',
    action === 'claim-ready' || listenerWaitTarget(action, subcommand) !== undefined);
  return { waitForDrain, waitForWork, waitSeconds };
}

function checkListFlags(body: BoardRequest, action: string) {
  if (body.labels !== undefined && !['create', 'list', 'claim-ready'].includes(action))
    {throw new Error('Use --label with create, list or claim --ready');}
  if (action !== 'list' && [body.state, body.by, body.post].some(v => v !== undefined))
    {throw new Error('Use --state, --by and --post with list');}
  if (action !== 'label' && [body.unset, body.conditions, body.absent].some(v => v !== undefined))
    {throw new Error('Use label conditions with board label');}
}

export function boardOptions(body: BoardRequest) {
  const [action = '', subcommand] = body.args;
  checkFilterFlags(body, action);
  const waits = waitOptions(body, action, subcommand);
  const createClaim = option(body.createClaim, yes, 'Use --claim with create', action === 'create');
  const after = option(body.after, positive, 'Use a positive --after entry with board post.', action === 'post');
  const file = option(body.file, absolutePath, 'Supply --file with board post', action === 'post');
  const kind = option(body.kind, text, 'Use --kind with hold', action === 'hold');
  const assignee = option(body.assignee, nonempty, 'Use --for with create or list', ['create', 'list'].includes(action));
  const pool = option(body.pool, yes, 'Use --pool with assign', action === 'assign');
  checkListFlags(body, action);
  const remove = option(body.remove, boolean, 'Use --remove with react', action === 'react');
  const entry = option(body.entry, positive, 'Supply a positive --entry sequence with react, reactions, label or labels',
    ['react', 'reactions', 'labels', 'label'].includes(action));
  return { ...waits, createClaim, after, file, kind, assignee, pool, remove, entry };
}

export function proposalOptions(body: BoardRequest) {
  return {
    version: option(body.version, positive, 'Supply a positive --version.'),
    sources: option(body.evidence, sequences, 'Use a recorded sequence with --evidence.') ?? [],
    multiple: option(body.multiple, boolean, 'Use --multiple with propose.'),
    replyTo: option(body.replyTo, positive, 'Use a recorded sequence with --reply-to.'),
    details: body.decisionDetails
  };
}

export function expectedRevision(raw: unknown, subject: 'assignment' | 'prerequisites') {
  return option(raw, revision, 'Supply a nonnegative ' + subject + ' version');
}

type Arguments = Record<string, unknown[]>;
type Forms<A extends Arguments> = { [K in keyof A]: z.ZodType<A[K]> };
type Command<A extends Arguments> = { [K in keyof A]: [K, ...A[K]] }[keyof A];
function parseCommand<A extends Arguments>(forms: Forms<A>) {
  const known = (name: string): name is Extract<keyof A, string> => Object.hasOwn(forms, name);
  return ([name = '', ...values]: string[]): Command<A> | undefined => {
    if (!known(name)) return undefined;
    const args = forms[name].safeParse(values);
    return args.success ? [name, ...args.data] : undefined;
  };
}

const task = z.tuple([nonempty]); const taskText = z.tuple([nonempty, text]); const pair = z.tuple([nonempty, nonempty]);
const optionalText = text.optional(); const taskTail = task.rest(text);
const rawNumber = text.transform(Number); const after = rawNumber.default(0);
const epoch = nonempty.transform(Number); const lease = z.tuple([nonempty, epoch]); const settlement = z.tuple([nonempty, epoch, optionalText]);
const leaseForms = {
  claim: task, renew: lease, release: lease, complete: settlement, fail: settlement, ask: settlement
} satisfies Record<LeaseControl['action'], z.ZodType>;
export const leaseActions = Object.keys(leaseForms);
export function isLeaseAction(action?: string): action is LeaseControl['action'] {
  return action !== undefined && Object.hasOwn(leaseForms, action);
}
const taskForms = {
  'reply-tip': task, show: task, labels: task, reactions: task, react: pair,
  'watch-lease': z.tuple([nonempty, rawNumber]), post: taskText, history: z.tuple([nonempty, after]),
  file: z.tuple([nonempty, rawNumber, text]), label: taskTail, wait: z.tuple([rawNumber, optionalText])
};
const decisionForms = {
  pair, 'prepare-rotation': task, decision: pair, propose: z.tuple([nonempty, nonempty, text]).rest(text)
};
export const decisionActions = Object.keys(decisionForms);

const optionalValue = z.tuple([optionalText]);
const hostForms = {
  ...taskForms, 'watch-lease': lease, 'seal-native': task, 'publication-receipts': task, 'plan-status': task, plan: task, reopen: task,
  hold: pair, unblock: lease, 'publication-status': pair, 'recovery-map': pair, 'recovery-message': pair, 'recovery-receipt': pair,
  cancel: taskText, list: z.tuple([after]), drain: optionalValue, resume: optionalValue, assign: z.tuple([nonempty, optionalText]),
  needs: taskTail, create: taskTail, operations: z.tuple([]), analytics: z.array(text), listeners: z.array(text),
  'publish-reply': z.tuple([nonempty, nonempty, text, text]), 'publish-edit': z.tuple([nonempty, nonempty, text, text, text])
};
const assignedForms = { ...taskForms, ...leaseForms };
export const assignedTaskNames = Object.keys(assignedForms);
export const assignedArguments = parseCommand(assignedForms);
export const leaseArguments = parseCommand(leaseForms);
function commands<A extends Arguments>(forms: Forms<A>) {
  return <C>(handlers: { [K in keyof A]: (context: C, args: A[K]) => unknown }) => {
    const routes = new Map<string, (context: C, args: string[]) => unknown>();
    const route = commandRoute<C>(boardUsage);
    for (const name in forms) if (Object.hasOwn(forms, name)) routes.set(name, route(forms[name], handlers[name]));
    return routes;
  };
}
export const hostCommands = commands(hostForms); export const decisionCommands = commands(decisionForms);
export function isLeaseCommand(value: ReturnType<typeof assignedArguments>): value is NonNullable<ReturnType<typeof leaseArguments>> {
  return value !== undefined && isLeaseAction(value[0]);
}

const chatForms = {
  'chat-read': optionalValue, 'chat-send': z.tuple([text]), 'chat-seen': z.array(text), 'chat-wait': z.tuple([text])
};
export const chatCommands = Object.keys(chatForms);
export const chatArguments = parseCommand(chatForms);
export const runWorkArguments = parseCommand({
  list: z.tuple([text]), claim: task, status: taskText, renew: taskText, submit: z.tuple([nonempty, text, text])
});
export const enrollmentArguments = parseCommand({
  prepare: z.tuple([text, text, text, optionalText]), join: optionalValue
});
export const pictureArguments = parseCommand({
  set: z.tuple([]), remove: z.tuple([]), pattern: z.tuple([text.regex(/^[0-9]{1,10}$/).transform(Number)])
});
