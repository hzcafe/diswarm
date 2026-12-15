import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import type { ForumAgent } from './forum-agent.js';
import type { Respond } from './forum-native.js';
import { discordId, leaseLength } from './forum-task.js';

export const agentUsage = `diswarm agent · Discord forum
  Set DISWARM_AGENT_FORUM_ID and DISWARM_AGENT_TOKEN_FILE (one Discord bot per worker)
  whoami | list [--archived] | inbox [--archived] | show POST | history POST [AFTER] | search TEXT [--archived]
  follow AFTER [--wait-seconds N] [--archived]
  activity --state PATH [--all] [--archived] [--limit 1-100] [--wait-seconds N]
  ack RECEIPT --state PATH | watch POST follow|mute|auto --state PATH
  answer POST MESSAGE TEXT [--version DIGEST]
  listen codex|claude (--from USER ... | --from-bot BOT) (--post POST | --after POST) [--mentioned] [--images] [--limit 1-100] [--wait-seconds N]
  create TITLE BRIEF [--request KEY] [--for USER] [--needs POST ...] [--tag TAG ...] [--base COMMIT | --project NAME] [--inbox MEMBER --via BOT]
  plan --file PLAN.json --request KEY [--preview] [--tag TAG ...] [--base COMMIT | --project NAME] [--inbox MEMBER --via BOT]
  adopt POST --version DIGEST [--for USER] [--needs POST ...] [--base COMMIT | --project NAME] [--inbox MEMBER --via BOT]
  notes POST [--history | --version MESSAGE_ID [--file NOTES.md]] (version 0 to start public notes)
  needs POST (--needs POST ... | --none) [--version REVISION]
  checkout POST --output PARENT [--repo LOCAL_REPO]
  submit POST REVIEWER --file PATCH [--repo LOCAL_REPO]
  work codex|claude (POST --claim ID | --ready --request KEY [--lease-seconds N] [--wait-seconds N] [--post POST] [--limit 1-100])
    --from CREATOR ... --base COMMIT [--project NAME] --reviewer ID --path FILE ... [--repo LOCAL_REPO] [--images]
  review codex|claude POST REVIEW_ID [--repo LOCAL_REPO] [--images]
  review codex|claude --ready --from CREATOR --by AUTHOR --base COMMIT [--project NAME] [--repo LOCAL_REPO] [--wait-seconds N] [--post POST] [--limit 1-100] [--after CONTROL] [--images]
  With --post and --limit, --after counts your accepted review decisions after that task control across restarts.
  accept POST REVIEW_ID [NOTE] [--repo LOCAL_REPO] | reject POST REVIEW_ID REASON
  ask POST REVIEW_ID QUESTION | clarify POST QUESTION_ID ANSWER
  For ask or block, repeat --option LABEL (2–12) and optionally add --multiple. Cite up to three messages with --source MESSAGE.
  claim POST [--lease-seconds N] | claim --ready [--from USER ...] [--wait-seconds N] [--lease-seconds N] [--request KEY]
  renew POST --claim ID [--lease-seconds N] | fail POST REASON | reopen POST | handoff POST USER [NOTE]
  assign POST [USER] [--version REVISION] | hold POST REASON [--version REVISION] | resume POST [HOLD_ID]
  Use --claim ID from lease.id with renew, checkout, handoff, block, release, submit, done or fail for leased work.
  post POST TEXT [--file PATH [--request KEY]] | file POST MESSAGE ATTACHMENT --output PATH [--sha256 HASH] [--version DIGEST]
  block POST QUESTION | release POST | done POST [RESULT] | cancel POST [REASON]
  Use list's checkpoint for follow. Use a message ID for history. IDs are Discord snowflakes.`;

const text = { type: 'string' } as const;
const many = { ...text, multiple: true } as const;
function parse(args: string[]) {
  return parseArgs({ args, allowPositionals: true, options: {
    history: { type: 'boolean' }, archived: { type: 'boolean' }, ready: { type: 'boolean' }, for: text, needs: many, none: { type: 'boolean' }, tag: many,
    preview: { type: 'boolean' }, inbox: text, via: text, option: many, source: many, multiple: { type: 'boolean' },
    file: text, output: text, base: text, project: text, repo: text, reviewer: text, path: many, 'wait-seconds': text,
    state: text, all: { type: 'boolean' }, limit: text, version: text, sha256: text, images: { type: 'boolean' }, mentioned: { type: 'boolean' },
    from: many, by: many, 'from-bot': text, post: text, after: text, 'lease-seconds': text, claim: text, request: text
  } });
}
type Options = ReturnType<typeof parse>['values'];
type Input = { agent: ForumAgent; id: string; arg: string; note: string; values: Options; respond?: Respond; signal?: AbortSignal };
type Spec = { min: number; max?: number; options?: (keyof Options)[]; run: (input: Input) => Promise<unknown> };

function waitSeconds(values: Options) {
  const seconds = Number(values['wait-seconds'] ?? 0);
  if (!Number.isSafeInteger(seconds) || seconds < 0) throw Error(agentUsage);
  return seconds;
}

function duration(values: Options) {
  const value = values['lease-seconds'];
  if (value === undefined) return undefined;
  const seconds = leaseLength(value);
  if (!seconds) throw Error('Choose a lease of 30 to 3600 seconds.');
  return seconds;
}

const expectedId = (id?: string) => id === undefined ? undefined : discordId(id);

function proof(values: Options) {
  return values.claim === undefined ? {} : { claim: discordId(values.claim) };
}

async function question({ agent, id, arg, note, values }: Input) {
  const { questionText } = await import('./forum-question.js');
  const check = note ? { expected: discordId(arg) } : proof(values);
  const input = { question: note || arg, options: values.option, multiple: values.multiple, sources: values.source };
  return agent.change(id, view => (note ? '!ask ' : '!block ') + questionText(view, input), check);
}

async function needs({ agent, id, values }: Input) {
  if (!!values.none === !!values.needs) throw Error(agentUsage);
  const parents = [...new Set((values.needs ?? []).map(discordId))];
  return agent.changeNeeds(discordId(id), parents, expectedId(values.version));
}

async function claim({ agent, id, values }: Input) {
  if (Boolean(id) === Boolean(values.ready)) throw Error(agentUsage);
  const lease = duration(values);
  if (id) {
    if (['from', 'request', 'wait-seconds'].some(key => key in values)) throw Error(agentUsage);
    return agent.change(id, lease ? '!claim ' + lease : '!claim');
  }
  if (values.request !== undefined && !/^[A-Za-z0-9_.-]{1,128}$/.test(values.request)) throw Error(agentUsage);
  const { takeReady } = await import('./forum-pickup.js');
  return takeReady(agent, { request: values.request, lease: lease ?? 900, from: (values.from ?? []).map(discordId), seconds: waitSeconds(values) });
}

async function follow({ agent, id, values }: Input) {
  const end = Date.now() + waitSeconds(values) * 1000;
  for (;;) {
    const page = await agent.scan({ archived: values.archived, after: id });
    if (page.items.length || Date.now() >= end) return page;
    await sleep(Math.min(end - Date.now(), 5000));
  }
}

function stateFile(values: Options) {
  if (!values.state?.trim()) throw Error(agentUsage);
  return values.state;
}

function pageSize(values: Options) {
  const limit = Number(values.limit ?? 25);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw Error(agentUsage);
  return limit;
}

async function listen({ agent, id, values, respond, signal }: Input) {
  if (id !== 'codex' && id !== 'claude') throw Error(agentUsage);
  if ((values.post === undefined) === (values.after === undefined)) throw Error(agentUsage);
  if ((values.from === undefined) === (values['from-bot'] === undefined)) throw Error(agentUsage);
  const scope = values.post === undefined ? { after: discordId(values.after) } : { post: discordId(values.post) };
  const actors = new Set((values.from ?? [values['from-bot']]).map(discordId));
  if (actors.has(agent.me)) throw Error('Choose a different sender from the worker bot.');
  const { listenForum } = await import('./forum-listen.js');
  return listenForum(agent, { ...scope, actors, bot: !values.from, harness: id, images: values.images, mentioned: values.mentioned, signal,
    limit: pageSize(values), seconds: waitSeconds(values) }, respond);
}

function queueOptions(values: Options) {
  return { seconds: waitSeconds(values), only: values.post === undefined ? undefined : discordId(values.post),
    limit: values.limit === undefined ? undefined : pageSize(values) };
}

function workTarget(arg: string, values: Options) {
  if (values.ready) {
    const request = values.request;
    if (arg || values.claim !== undefined || !request || !/^[A-Za-z0-9_.-]{1,128}$/.test(request)) throw Error(agentUsage);
    return { request, ...queueOptions(values), lease: duration(values) ?? 900 };
  }
  if (['request', 'wait-seconds', 'lease-seconds', 'limit', 'post'].some(key => key in values)) throw Error(agentUsage);
  return { post: discordId(arg), claim: discordId(values.claim) };
}

async function implement({ agent, id, arg, values, respond, signal }: Input) {
  if (id !== 'codex' && id !== 'claude') throw Error(agentUsage);
  if (!values.from || !values.base || !values.path) throw Error(agentUsage);
  const { work } = await import('./forum-work.js');
  return work(agent, { harness: id, respond, signal, images: values.images, repo: values.repo, commit: values.base, project: values.project, paths: values.path,
    reviewer: discordId(values.reviewer), from: values.from.map(discordId) }, workTarget(arg, values));
}

function reviewAnchor(values: Options) {
  if (values.after === undefined) return undefined;
  if (!values.ready || !values.post || !values.limit) throw Error(agentUsage);
  return discordId(values.after);
}

async function review({ agent, id, arg, note, values, respond, signal }: Input) {
  if (id !== 'codex' && id !== 'claude') throw Error(agentUsage);
  const after = reviewAnchor(values);
  const { reviewPatch } = await import('./forum-verdict.js');
  const options = { harness: id, images: values.images, repo: values.repo, respond, signal } as const;
  if (values.ready) {
    if (arg || !values.from || !values.by || !values.base) throw Error(agentUsage);
    return reviewPatch(agent, options, { creators: values.from.map(discordId), authors: values.by.map(discordId),
      commit: values.base, project: values.project, after, ...queueOptions(values) });
  }
  if (['from', 'by', 'base', 'project', 'wait-seconds', 'limit', 'post'].some(key => key in values)) throw Error(agentUsage);
  return reviewPatch(agent, options, { post: discordId(arg), review: discordId(note) });
}

const commands = new Map<string, Spec>([
  ['whoami', { min: 0, run: async ({ agent: { me, guild, forum, chatTags } }) => ({ me, guild, forum, ...chatTags.length ? { chatTags } : {} }) }],
  ['list', { min: 0, options: ['archived'], run: ({ agent, values }) => agent.scan({ archived: values.archived }) }],
  ['inbox', { min: 0, options: ['archived'], run: ({ agent, values }) => agent.scan({ archived: values.archived, inbox: true }) }],
  ['search', { min: 1, options: ['archived'], run: ({ agent, values, id }) => agent.scan({ archived: values.archived, search: id }) }],
  ['follow', { min: 1, options: ['archived', 'wait-seconds'], run: follow }],
  ['listen', { min: 1, options: ['post', 'after', 'from', 'from-bot', 'limit', 'wait-seconds', 'images', 'mentioned'], run: listen }],
  ['activity', { min: 0, options: ['state', 'all', 'archived', 'limit', 'wait-seconds'], run: async ({ agent, values }) => {
    const { activity } = await import('./forum-activity.js');
    const limit = pageSize(values);
    return activity(agent, stateFile(values), { all: values.all, archived: values.archived, limit, seconds: waitSeconds(values) });
  } }],
  ['ack', { min: 1, options: ['state'], run: async ({ agent, values, id }) => {
    const { acknowledge } = await import('./forum-activity.js');
    return acknowledge(agent, stateFile(values), id);
  } }],
  ['watch', { min: 2, options: ['state'], run: async ({ agent, values, id, arg }) => {
    const { watch } = await import('./forum-activity.js');
    if (arg !== 'follow' && arg !== 'mute' && arg !== 'auto') throw Error(agentUsage);
    return watch(agent, stateFile(values), discordId(id), arg);
  } }],
  ['answer', { min: 3, options: ['version'], run: ({ agent, values, id, arg, note }) => {
    if (values.version !== undefined && !/^[a-f0-9]{64}$/.test(values.version)) throw Error(agentUsage);
    return agent.answer(id, arg, note, values.version);
  } }],
  ['create', { min: 2, options: ['inbox', 'via', 'for', 'needs', 'tag', 'base', 'project', 'request'], run: ({ agent, id, arg, values }) => agent.create(id, arg, values) }],
  ['plan', { min: 0, options: ['inbox', 'via', 'file', 'request', 'preview', 'tag', 'base', 'project'], run: ({ agent, values }) => {
    if (!values.file || !values.request) throw Error(agentUsage);
    return agent.plan(values.file, { ...values, request: values.request });
  } }],
  ['adopt', { min: 1, options: ['inbox', 'via', 'for', 'needs', 'base', 'project', 'version'], run: ({ agent, id, values }) => agent.adopt(discordId(id), values) }],
  ['notes', { min: 1, options: ['version', 'file', 'history'], run: ({ agent, id, values }) => agent.notes(discordId(id), values) }],
  ['show', { min: 1, run: ({ agent, id }) => agent.inspect(id) }],
  ['history', { min: 1, max: 2, run: ({ agent, id, arg }) => agent.inspect(id, arg || '0') }],
  ['post', { min: 2, options: ['file', 'request'], run: ({ agent, id, arg, values }) => agent.post(id, arg, values.file, values.request) }],
  ['file', { min: 3, options: ['output', 'sha256', 'version'], run: ({ agent, id, arg, note, values }) => {
    const { output, sha256, version } = values;
    if (!output) throw Error(agentUsage);
    return agent.download(id, discordId(arg), discordId(note), { output, sha256, version });
  } }],
  ['checkout', { min: 1, options: ['output', 'repo', 'claim'], run: async ({ agent, id, values }) => {
    if (!values.output) throw Error(agentUsage);
    const { checkout } = await import('./forum-review.js');
    return checkout(agent, id, values.output, { repo: values.repo, ...proof(values) });
  } }],
  ['submit', { min: 2, options: ['file', 'repo', 'claim'], run: async ({ agent, id, arg, values }) => {
    if (!values.file) throw Error(agentUsage);
    const { submit } = await import('./forum-review.js');
    return submit(agent, id, arg, { file: values.file, repo: values.repo, ...proof(values) });
  } }],
  ['work', { min: 1, max: 2, options: ['repo', 'ready', 'from', 'reviewer', 'base', 'path', 'claim', 'request', 'wait-seconds', 'lease-seconds', 'post', 'limit', 'images', 'project'], run: implement }],
  ['review', { min: 1, max: 3, options: ['repo', 'ready', 'from', 'by', 'base', 'wait-seconds', 'post', 'limit', 'after', 'images', 'project'], run: review }],
  ['accept', { min: 2, max: 3, options: ['repo'], run: async ({ agent, id, arg, note, values }) => {
    const { accept } = await import('./forum-review.js');
    return accept(agent, id, arg, { note, repo: values.repo });
  } }],
  ['ask', { min: 3, options: ['option', 'multiple', 'source'], run: question }],
  ['block', { min: 2, options: ['claim', 'option', 'multiple', 'source'], run: question }],
  ['clarify', { min: 3, run: ({ agent, id, arg, note }) => agent.change(id, '!clarify ' + note, { expected: discordId(arg) }) }],
  ['reject', { min: 3, run: ({ agent, id, arg, note }) => agent.change(id, '!reject ' + discordId(arg) + ' ' + note) }],
  ['claim', { min: 0, max: 1, options: ['ready', 'from', 'wait-seconds', 'lease-seconds', 'request'], run: claim }],
  ['renew', { min: 1, options: ['lease-seconds', 'claim'], run: ({ agent, id, values }) => {
    const seconds = duration(values);
    return agent.change(id, seconds ? '!renew ' + seconds : '!renew', { claim: discordId(values.claim) });
  } }],
  ['needs', { min: 1, options: ['needs', 'none', 'version'], run: needs }],
  ['hold', { min: 2, options: ['version'], run: ({ agent, id, arg, values }) => agent.change(id, '!hold ' + arg, { expected: expectedId(values.version) }) }],
  ['resume', { min: 1, max: 2, run: ({ agent, id, arg }) => agent.change(id, '!resume', { expected: expectedId(arg || undefined) }) }],
  ['assign', { min: 1, max: 2, options: ['version'], run: ({ agent, id, arg, values }) =>
    agent.change(id, arg ? '!assign <@' + discordId(arg) + '>' : '!assign', { expected: expectedId(values.version) }) }],
  ['handoff', { min: 2, max: 3, options: ['claim'], run: ({ agent, id, arg, note, values }) =>
    agent.change(id, '!handoff <@' + discordId(arg) + '>' + (note ? '\n' + note : ''), proof(values)) }]
]);
for (const name of ['release', 'done', 'cancel', 'fail', 'reopen']) {
  const min = name === 'fail' ? 2 : 1;
  commands.set(name, { min, max: name === 'done' || name === 'cancel' ? 2 : min,
    options: ['release', 'done', 'fail'].includes(name) ? ['claim'] : [],
    run: ({ agent, id, arg, values }) => agent.change(id, '!' + name + (arg ? ' ' + arg : ''), proof(values)) });
}

const argumentsFor = ([id = '', arg = '', note = '']: string[]) => ({ id, arg, note });

export async function forumCommand(agent: ForumAgent, args: string[], respond?: Respond, signal?: AbortSignal) {
  const { positionals, values } = parse(args);
  const [command = '', ...params] = positionals;
  const spec = commands.get(command);
  if (!spec || params.length < spec.min || params.length > (spec.max ?? spec.min)) throw Error(agentUsage);
  const options = new Set<string>(spec.options);
  if (params.some(p => !p.trim()) || Object.keys(values).some(k => !options.has(k))) throw Error(agentUsage);
  return spec.run({ agent, ...argumentsFor(params), values, respond, signal });
}

async function workerToken(path: string) {
  const file = await open(path, constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) || stat.size > 1024)
      throw Error('Use a private worker bot token file owned by your user (mode 0600).');
    const token = (await file.readFile('utf8')).trim();
    if (!token) throw Error('Missing Discord bot token.');
    return token;
  } finally { await file.close(); }
}

async function runCommand(agent: ForumAgent, args: string[]) {
  if (args[0] !== 'work' && args[0] !== 'review' && args[0] !== 'listen') return forumCommand(agent, args);
  const stop = new AbortController();
  const interrupt = () => stop.abort(Error('SIGINT'));
  const terminate = () => stop.abort(Error('SIGTERM'));
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', terminate);
  try {
    return await forumCommand(agent, args, undefined, stop.signal);
  } catch (error) {
    if (!stop.signal.aborted) throw error;
    const interrupted = stop.signal.reason.message;
    process.exitCode = interrupted === 'SIGINT' ? 130 : 143;
    return { interrupted, message: error instanceof Error ? error.message : 'Check the current claim.' };
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', terminate);
  }
}

export async function forumCli(args: string[], env = process.env) {
  if (!args.length || args[0] === 'help' || args[0] === '--help') return agentUsage;
  const path = env.DISWARM_AGENT_TOKEN_FILE, forum = env.DISWARM_AGENT_FORUM_ID, expected = env.DISWARM_AGENT_BOT_ID;
  if (!path || !forum) throw Error(agentUsage);
  const token = await workerToken(path);
  const { DefaultRestOptions, REST } = await import('discord.js');
  const { ForumAgent } = await import('./forum-agent.js');
  const rest = new REST({
    retries: 0,
    makeRequest(url, init) {
      if (new URL(url).origin !== 'https://discord.com') throw Error('Unexpected Discord API origin.');
      return DefaultRestOptions.makeRequest(url, { ...init, redirect:'error' });
    }
  }).setToken(token);
  const agent = await ForumAgent.connect({
    get: rest.get.bind(rest),
    post(route, options) {
      if (JSON.stringify(options?.body ?? {}).includes(token) ||
          options?.files?.some(file => Buffer.isBuffer(file.data) && file.data.includes(token)))
        throw Error('Refusing to share the worker token.');
      return rest.post(route, options);
    }
  }, forum);
  if (expected !== undefined && agent.me !== discordId(expected)) throw Error('Unexpected worker bot identity.');
  return JSON.stringify(await runCommand(agent, args), null, 2);
}
