import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { activityCommands } from './board-activity-controls.js';
import { assignedCommands } from './board-assigned-work.js';
import { chatCommands } from './board-chats.js';
import { uploadPersonalFile } from './board-file-commands.js';
import { boardOutput, uploadDMFile, writeBoardOutput } from './board-file-transfer.js';
import { decodeNote, maxNoteBytes } from './board-notes.js';
import { maxPictureBytes } from './board-pictures.js';
import { planBytes } from './board-plans.js';
import { boardUsage, decisionActions, enrollmentArguments, listenerWaitTarget } from './board-request.js';
import { agentCredential, boardSocketRequest, socketPath } from './board-service-socket.js';
import { readBoundedStream } from './bounded-stream.js';

const optionalNumber = (value?: string) => value === undefined ? undefined : Number(value);
const slowSpaceCommands = ['preview-export', 'export-history', 'profile', 'picture'];
const enrollmentCommands = new Set(['participant', 'participant-picture', 'picture', 'runtime', 'presence', ...decisionActions]);
const enrollmentUsage = 'Use --credential-file PATH with pair, prepare-rotation, propose or decision.';
const requiredCredential = new Map<string, string>([
  ...['dm', ...chatCommands].map(command => [command, 'Use --credential-file PATH for private chat.'] as const),
  ['presence', 'Use board presence --credential-file PATH for your own agent.'],
  ['run-work', 'Use --credential-file PATH with run-work.'],
  ['space', 'Use --credential-file with named Board commands.'],
  ['files', 'Use board files with --credential-file PATH.'],
  ['inbox', 'Use board inbox with --credential-file PATH.']
]);

const string = { type: 'string' } as const; const strings = { ...string, multiple: true } as const; const flag = { type: 'boolean' } as const;
const cliOptions = {
  profile: string, 'request-id': string, after: string, remove: flag, label: strings, unset: strings, if: strings,
  'if-unset': strings, entry: string, state: string, by: string, post: string, for: string, claim: flag,
  'wait-seconds': string, pool: flag, kind: string, multiple: flag, 'credential-file': string, 'reply-to': string,
  version: string, evidence: strings, as: string, avatar: string, sort: string, cursor: string, file: string,
  output: string, ready: flag, from: strings, wait: flag
};
const parseCli = (args: string[]) => parseArgs({ args, allowPositionals: true, options: cliOptions });
type CliOptions = ReturnType<typeof parseCli>['values'];
interface Command { action: string; subcommand: string | undefined; positionals: string[]; options: CliOptions }

async function readDocument(file: string, limit: number, tooBig: string) {
  const input = file === '-' ? Bun.stdin : Bun.file(file);
  if (file !== '-' && input.size > limit) throw new Error(tooBig);
  return readBoundedStream(input.stream(), limit, () => new Error(tooBig));
}

async function cliDocument(action: string, count: number, file?: string) {
  if (action === 'plan') {
    if (count !== 2 || !file) throw new Error('Use board plan KEY --file PLAN.json');
    const bytes = await readDocument(file, planBytes, 'Plan exceeds 2 MiB');
    return { plan: JSON.parse(bytes.toString('utf8')) as unknown };
  }
  if (action === 'save-notes') {
    if (count !== 4 || !file) throw new Error('Use save-notes TASK BOUNDARY VERSION --file NOTES.md.');
    return { noteBody: decodeNote(await readDocument(file, maxNoteBytes, 'Notes exceed 200,000 UTF-8 bytes.')) };
  }
  if (action === 'propose' && file) {
    const bytes = await readDocument(file, 128 * 1024, 'Inbox evidence JSON exceeds 128 KiB.');
    return { decisionDetails: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown };
  }
  return undefined;
}

async function enrollmentCli(dir: string, args: string[], signal?: AbortSignal) {
  const { positionals, values } = parseArgs({ args, allowPositionals: true, options: { 'invite-file': string, 'credential-file': string } });
  const [verb] = enrollmentArguments(positionals.slice(1)) ?? [];
  const inviteFile = values['invite-file']; const workerFile = values['credential-file'];
  if (!verb || !inviteFile || Boolean(workerFile) !== (verb === 'join'))
    {throw new Error('Use enrollment prepare OWNER USES MINUTES [NAME] --invite-file PATH or enrollment join [NAME] --invite-file PATH --credential-file WORKER.');}
  const secret = await agentCredential(inviteFile, verb === 'prepare');
  const credential = workerFile ? await agentCredential(workerFile, true) : secret;
  const response = await boardSocketRequest(dir, credential, { args: positionals, profile: 'enrollment', request: randomUUID() },
    { signal, invite: workerFile ? secret : undefined });
  return JSON.stringify(await response.json());
}

function checkReady({ action, positionals, options: { ready } }: Command) {
  if (ready && (action !== 'claim' || positionals.length !== 1)) throw new Error('Use claim --ready without a task ID');
}

function checkWaitFlags(command: Command) {
  const { action, subcommand, options } = command;
  const { ready, from, wait } = options;
  checkReady(command);
  const drainWait = action === 'drain' && wait;
  const listenerWait = options['wait-seconds'] !== undefined && listenerWaitTarget(action, subcommand) === undefined;
  if ((from || (wait && !drainWait) || listenerWait) && !ready)
    {throw new Error('Use --from and --wait with claim --ready');}
}

function pushAuthor({ action, subcommand, positionals, options }: Command) {
  if (options.as === undefined && options.avatar === undefined) return;
  if (action !== 'space' || !['post', 'mention', 'reply'].includes(subcommand ?? '') || !options.as)
    {throw new Error('Use --as NAME and optional --avatar URL|remove with a named Board post, reply or mention.');}
  positionals.push('--as', options.as);
  if (options.avatar !== undefined) positionals.push(options.avatar);
}

async function pushSchema({ action, subcommand, positionals, options }: Command) {
  if (action !== 'space' || !options.file) return;
  if (subcommand !== 'register-schema' || positionals.length !== 3)
    {throw new Error('Use space register-schema BOARD --file SCHEMA.json.');}
  const file = Bun.file(options.file);
  if (file.size > 64 * 1024) throw new Error('Schema registration exceeds 64 KiB.');
  positionals.push(JSON.stringify(await file.json()));
}

function resolvePublishPaths({ action, positionals }: Command) {
  const [, , stage, writer] = positionals;
  if (!['publish-reply', 'publish-edit'].includes(action) || positionals.length < 5 || stage === undefined || writer === undefined) return;
  positionals[2] = resolve(stage);
  positionals[3] = resolve(writer);
}

async function expandPositionals(command: Command) {
  pushAuthor(command);
  await pushSchema(command);
  resolvePublishPaths(command);
}

function checkCredentialFile({ action, options }: Command) {
  const path = options['credential-file'];
  const enrollment = enrollmentCommands.has(action);
  const required = requiredCredential.get(action) ?? (enrollment ? enrollmentUsage : undefined);
  if (!path) {
    if (required) throw new Error(required);
    return;
  }
  if (options.profile && !enrollment) throw new Error('Use either a local profile or a private agent credential');
  if (!required && action !== 'recovery-file' && !assignedCommands.includes(action)) throw new Error(enrollmentUsage);
}

function checkDecisionOptions({ action, options }: Command) {
  if (action === 'propose') return;
  const version = options.version !== undefined && action !== 'needs' && action !== 'assign';
  if (options.multiple || version || options.evidence || options['reply-to'])
    {throw new Error('Use decision options with propose. --version also applies to needs.');}
}

function checkCredentialUse(command: Command) {
  checkCredentialFile(command);
  checkDecisionOptions(command);
}

async function pictureUpload({ action, subcommand, options }: Command) {
  if (action !== 'picture') return undefined;
  if (Boolean(options.file) !== (subcommand === 'set')) throw new Error('Supply --file IMAGE with picture set.');
  if (!options.file) return undefined;
  const file = Bun.file(options.file);
  const bytes = Buffer.from(await file.slice(0, maxPictureBytes + 1).arrayBuffer());
  if (bytes.length > maxPictureBytes) throw new Error('Pictures are limited to 256 KiB.');
  return bytes.toString('base64');
}

function waitsForResponse({ action, subcommand, options }: Command) {
  return (action === 'space' && slowSpaceCommands.includes(subcommand ?? '')) ||
    listenerWaitTarget(action, subcommand) !== undefined || activityCommands.includes(action) || !!options.wait || !!options['wait-seconds'] ||
    ['participant', 'participant-picture', 'wait', 'search', 'directory', 'publish-reply', 'publish-edit'].includes(action);
}

function requestTarget({ action, positionals, options }: Command) {
  const { ready, from, wait } = options;
  const drainWait = action === 'drain' && wait;
  const file = options.file && !['picture', 'propose', 'space', 'plan', 'save-notes'].includes(action) ? resolve(options.file) : undefined;
  return {
    args: ready ? ['claim-ready', ...from ?? []] : positionals,
    waitForWork: drainWait ? undefined : wait, waitForDrain: drainWait || undefined, file
  };
}

function requestFields({ options }: Command) {
  return {
    waitSeconds: optionalNumber(options['wait-seconds']), createClaim: options.claim,
    assignee: options.for, pool: options.pool, kind: options.kind,
    after: optionalNumber(options.after), sort: options.sort, cursor: options.cursor, remove: options.remove,
    labels: options.label, unset: options.unset, conditions: options.if, absent: options['if-unset'],
    state: options.state, by: options.by, post: options.post, entry: optionalNumber(options.entry),
    multiple: options.multiple, replyTo: optionalNumber(options['reply-to']), version: optionalNumber(options.version),
    evidence: options.evidence?.map(Number)
  };
}

function requestIdentity({ options }: Command) {
  return {
    profile: options.profile ?? process.env.BOARD_PROFILE ?? process.env.CODEX_THREAD_ID ?? 'operator',
    request: options['request-id'] ?? randomUUID()
  };
}

function directUpload(upload: { dir: string; token: string; file: string; signal: AbortSignal | undefined }, command: Command) {
  const { dir, token, file, signal } = upload;
  const send = command.action === 'files' ? uploadPersonalFile : uploadDMFile;
  return send({ unix: socketPath(dir), token, file, signal }, command.positionals, command.options['request-id'] ?? randomUUID());
}

export async function boardCli(dir: string, args: string[], signal?: AbortSignal): Promise<string> {
  if (args[0] === 'enrollment') return enrollmentCli(dir, args, signal);
  const { positionals, values: options } = parseCli(args);
  const [action, subcommand] = positionals;
  if (action === undefined) return boardUsage;
  const command: Command = { action, subcommand, positionals, options };
  checkWaitFlags(command);
  const output = boardOutput(action, subcommand, options.output);
  await expandPositionals(command);
  checkCredentialUse(command);
  const document = await cliDocument(action, positionals.length, options.file);
  const path = options['credential-file'];
  const credential = path && await agentCredential(path, action === 'pair' || action === 'prepare-rotation');
  if (options.file && credential && (action === 'files' || action === 'dm'))
    {return directUpload({ dir, token: credential, file: options.file, signal }, command);}
  const picture = await pictureUpload(command);
  const response = await boardSocketRequest(dir, credential, {
    ...requestTarget(command), ...document, pictureUpload: picture, ...requestFields(command), ...requestIdentity(command)
  }, { signal, wait: waitsForResponse(command) });
  return writeBoardOutput(response, output);
}
