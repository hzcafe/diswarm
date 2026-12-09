import type { LeaseControl } from './board.js';
import { z } from 'zod';
import { checked, commandRoute } from './validation.js';
import { searchQuery } from './board-search.js';
import { activityCommands, activityStream } from './board-activity-controls.js';

const envelope = z.looseObject({ args: z.array(z.string()), profile: z.string().regex(/^[a-zA-Z0-9._-]{1,80}$/), request: z.string() });
export type BoardRequest = z.output<typeof envelope>;
const yes = z.literal(true), boolean = z.boolean(), text = z.string();
const positive = z.int().positive(), seconds = positive.max(2147483);
const absolutePath = text.startsWith('/'), nonempty = text.min(1), revision = z.int().nonnegative();
const sequences = z.array(z.int());
const cursorCommands = new Set(['search', 'directory', 'space', ...activityCommands]);

export function boardEnvelope(body: string, bytes: number) {
  const raw: unknown = JSON.parse(body);
  if (bytes > 32 * 1024) {
    const args = raw && typeof raw === 'object' && 'args' in raw && Array.isArray(raw.args) ? raw.args : [];
    const [verb, subcommand] = args;
    const kib = verb === 'picture' && subcommand === 'set' ? 352
      : verb === 'space' && subcommand === 'register-schema' ? 96
      : verb === 'propose' ? 160 : 32;
    if (bytes > kib * 1024 && !['plan', 'save-notes'].includes(verb)) throw Error('Board request exceeds 32 KiB');
  }
  const request = envelope.safeParse(raw);
  if (!request.success) throw Error('Invalid board request');
  return request.data;
}

export function listenerWaitTarget(action: string, subcommand?: string) {
  if (action === 'activity-wait') return 'Activity';
  if (action === 'chat-wait') return 'agent chat';
  if (action === 'dm' && subcommand === 'wait') return 'a Board DM';
}

function option<T>(value: unknown, schema: z.ZodType<T>, error: string, allowed = true): T | undefined {
  if (value === undefined) return;
  const result = schema.safeParse(value);
  if (!allowed || !result.success) throw Error(error);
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

export function boardOptions(body: BoardRequest) {
  const [action = '', subcommand] = body.args;
  if ((body.sort !== undefined && action !== 'search') || (body.cursor !== undefined && !cursorCommands.has(action)))
    throw Error('Use --sort with search and --cursor with search, directory, Activity or named Boards.');
  const waitForDrain = option(body.waitForDrain, yes, 'Use drain --wait to wait for current workers.', action === 'drain');
  const waitForWork = option(body.waitForWork, boolean, 'Use --wait with claim --ready', action === 'claim-ready');
  const waitSeconds = option(body.waitSeconds, seconds,
    'Use a positive --wait-seconds with claim --ready, activity-wait, chat-wait or dm wait (up to 2147483 seconds)',
    action === 'claim-ready' || listenerWaitTarget(action, subcommand) !== undefined);
  const createClaim = option(body.createClaim, yes, 'Use --claim with create', action === 'create');
  const after = option(body.after, positive, 'Use a positive --after entry with board post.', action === 'post');
  const file = option(body.file, absolutePath, 'Supply --file with board post', action === 'post');
  const kind = option(body.kind, text, 'Use --kind with hold', action === 'hold');
  const assignee = option(body.assignee, nonempty, 'Use --for with create or list', ['create', 'list'].includes(action));
  const pool = option(body.pool, yes, 'Use --pool with assign', action === 'assign');
  if (body.labels !== undefined && !['create', 'list', 'claim-ready'].includes(action))
    throw Error('Use --label with create, list or claim --ready');
  if (action !== 'list' && [body.state, body.by, body.post].some(v => v !== undefined))
    throw Error('Use --state, --by and --post with list');
  if (action !== 'label' && [body.unset, body.conditions, body.absent].some(v => v !== undefined))
    throw Error('Use label conditions with board label');
  const remove = option(body.remove, boolean, 'Use --remove with react', action === 'react');
  const entry = option(body.entry, positive, 'Supply a positive --entry sequence with react, reactions, label or labels',
    ['react', 'reactions', 'labels', 'label'].includes(action));
  return { waitForDrain, waitForWork, waitSeconds, createClaim, after, file, kind, assignee, pool, remove, entry };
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
    if (!known(name)) return;
    const args = forms[name].safeParse(values);
    if (args.success) return [name, ...args.data];
  };
}

const task = z.tuple([nonempty]), taskText = z.tuple([nonempty, text]), pair = z.tuple([nonempty, nonempty]);
const optionalText = text.optional(), taskTail = task.rest(text);
const rawNumber = text.transform(Number), after = rawNumber.default(0);
const epoch = nonempty.transform(Number), lease = z.tuple([nonempty, epoch]), settlement = z.tuple([nonempty, epoch, optionalText]);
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
    for (const name in forms) routes.set(name, route(forms[name], handlers[name]));
    return routes;
  };
}
export const hostCommands = commands(hostForms), decisionCommands = commands(decisionForms);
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

export const boardUsage = 'diswarm board space linear-read BOARD CHANNEL INSTALLATION TARGET [--cursor CURSOR] --credential-file PATH | picture set --file IMAGE | picture remove | picture pattern SEED | participant-picture TASK ACTOR --output PATH | space picture BOARD ACTOR --output PATH (picture commands require --credential-file PATH) | runtime set JSON|null --credential-file PATH | space profile BOARD ACTOR --credential-file PATH | enrollment prepare OWNER USES MINUTES [NAME] --invite-file PATH | enrollment join [NAME] --invite-file PATH --credential-file WORKER | inbox [list|search|get|done|dismiss|restore|move|file] ARGS --credential-file PATH | prepare-history CHANNEL.zip | stage-current OUTPUT_DIRECTORY | cutover-check PARKED_STAGE | park-source PARKED_STAGE GENERATION | unpark-source TICKET | activate-native PARKED_STAGE TICKET | seal-native TICKET | stage-tasks BACKUP FORUM OUTPUT | publish-reply TASK PARKED_STAGE STOPPED_NATIVE_WRITER NATIVE_REPLY [--profile NAME] | publish-edit TASK PARKED_STAGE STOPPED_NATIVE_WRITER NATIVE_REPLY NATIVE_REVISION [--profile NAME] | publication-status NATIVE_ORIGIN NATIVE_REPLY | publication-receipts NATIVE_ORIGIN --output FILE | recover-task-delta BACKUP PARKED_STAGE NATIVE_SNAPSHOT OUTPUT [PUBLICATION_RECEIPTS] | recovery-map NATIVE_ORIGIN NATIVE_TASK | recovery-receipt NATIVE_ORIGIN EVENT_ID | recovery-message NATIVE_ORIGIN NATIVE_REPLY | recovery-file NATIVE_ORIGIN UPLOAD_ID --output PATH | presence --credential-file PATH | dm list|contacts|open|read|wait|send|file|seen … --credential-file PATH | chat-read [AFTER] | chat-send MESSAGE | chat-seen POSITION... | chat-wait AFTER [--wait-seconds N] (chat commands require --credential-file PATH) | space threads BOARD CHANNEL [--cursor CURSOR] | space thread BOARD CHANNEL MESSAGE [--cursor REPLY_ID] | space reply BOARD CHANNEL PARENT TEXT [--as NAME] [--avatar URL|remove] | space profiles BOARD CHANNEL | space post BOARD CHANNEL TEXT [--as NAME] [--avatar URL|remove] | space list|info|mentions|read-mention|candidates|mention|members|member-add|member-remove|channel-info|archive|reopen|channels|channel|history|preview-export|export-history|preview-history|import-history|search-history|message|file|post|schedules|cancel-schedule|watchers|watcher|preview-watcher|install-watcher|stop-watcher|remind-watcher|rules|preview-rule|test-rules|apply-rule|access|grants|grant|revoke|install|integrations|schemas|schema|register-schema … --credential-file PATH | activity TASK_ID|all [unread|all|mentions|replies|reactions] [--cursor PAGE] | activity-read TASK_ID|all page|all --cursor PAGE | activity-follow TASK_ID follow|mute|auto|status | activity-poll TASK_ID|all --cursor CHECKPOINT | activity-wait TASK_ID|all --cursor CHECKPOINT [--wait-seconds N] | search TASK_ID|all "query" [--sort newest|oldest|relevance] [--cursor TOKEN] | directory TASK_ID|all NAME [--cursor TOKEN] | operations | ready | health [OPERATOR_DISCORD_ID] | analytics OPERATOR_ID [space BOARD CHANNEL|*] [FROM_UTC TO_UTC] | listeners OPERATOR_ID [FROM_UTC TO_UTC] | drain [REVISION] [--wait] | resume [REVISION] | stage-tasks BACKUP_STATE_DIRECTORY FORUM_ID OUTPUT_DIRECTORY | verify-notes-backup BACKUP_STATE_DIRECTORY | notes TASK [VERSION] | note-history TASK [BEFORE] | save-notes TASK BOUNDARY VERSION --file NOTES.md | list [AFTER] [--state STATE] [--by OWNER] [--for ASSIGNEE] [--post CHANNEL] [--label KEY=VALUE ...] | react ID EMOJI [--remove] [--entry SEQ] | reactions ID [--entry SEQ] | labels ID [--entry SEQ] | label ID [KEY=VALUE ...] [--unset KEY] [--if KEY=VALUE] [--if-unset KEY] [--entry SEQ] | show ID | history ID [AFTER] | wait AFTER [ID] | create "task" [NEEDS_ID ...] [--for PROFILE] [--label KEY=VALUE ...] [--claim] | assign ID (PROFILE | --pool) [--version N] | needs ID [NEEDS_ID ...] [--version N] | plan KEY --file PLAN.json | plan-status KEY | reply-tip ID | post ID "message" [--file PATH] [--after ENTRY] | file ID SEQ HASH --output PATH | claim ID | claim --ready [--label KEY=VALUE ...] [--from OWNER ...] [--wait | --wait-seconds N] | renew ID EPOCH | release ID EPOCH | hold ID "reason" [--kind KIND] | ask ID EPOCH "question" | unblock ID EPOCH | complete ID EPOCH ["result"] | fail ID EPOCH "reason" | cancel ID "reason" | run-work list RUN|claim INVITATION|status INVITATION WORKER|renew INVITATION WORKER|submit INVITATION WORKER SHA256 --credential-file PATH | pair OWNER NAME --credential-file PATH | prepare-rotation AGENT --credential-file NEW_PATH | propose ID|chat KEY "question" ["choice" ...] --credential-file PATH [--multiple] [--version N] [--reply-to SEQ] [--evidence SEQ ...] [--file DETAILS.json] | decision ID|chat KEY --credential-file PATH | reopen ID [--profile NAME] [--request-id KEY]';
