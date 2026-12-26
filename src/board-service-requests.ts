import { activityCommands, type ActivityControls } from './board-activity-controls.js';
import { boardBearer, type BoardAgentAccess } from './board-agent-access.js';
import { assignedCommands } from './board-assigned-work.js';
import type { BoardBrowser } from './board-browser.js';
import { chatCommands, type BoardChats } from './board-chats.js';
import type { BoardDirectMessages } from './board-direct-messages.js';
import type { BoardEnrollmentInvites } from './board-enrollment-invites.js';
import { fileCommand } from './board-file-commands.js';
import { boardFileResponse } from './board-file-transfer.js';
import type { BoardFiles } from './board-files.js';
import { BoardBusy } from './board-health.js';
import { labelEdits, taskFilter, type LabelCommand } from './board-labels.js';
import { NotesConflict } from './board-notes.js';
import { maxPictureBytes } from './board-pictures.js';
import { planBytes } from './board-plans.js';
import type { BoardPresence } from './board-presence.js';
import type { BoardProfiles } from './board-profiles.js';
import { ReplyConflict } from './board-reply-tip.js';
import {
  activityCursor, boardEnvelope, boardOptions, boardUsage, enrollmentArguments, leaseActions, leaseArguments,
  listenerWaitTarget, pictureArguments, searchOptions, type BoardRequest
} from './board-request.js';
import { BoardServiceRoutes } from './board-service-routes.js';

type Enrollment = NonNullable<ReturnType<BoardAgentAccess['enrollment']>>;
interface Caller { req: Request; authorization: string | null; bearer: string | undefined; observed: Enrollment | undefined }
interface Parsed extends Caller {
  body: BoardRequest; args: string[]; action: string; id: string | undefined; epoch: string | undefined;
  actor: string; request: string; signal: AbortSignal; waiting: boolean; options: ReturnType<typeof boardOptions>;
}
interface Call extends Parsed { filter: ReturnType<typeof taskFilter>; edit: LabelCommand }
interface Deadline { signal: AbortSignal; target: string }
type Handler = (call: Call) => unknown;

const managedCommands = new Set([
  'create', 'assign', 'post', 'reply-tip', 'file', 'operations', 'listeners', 'analytics', 'show', 'history', 'wait',
  'cancel', 'reopen', 'unblock', 'seal-native', 'space', 'dm', 'files', 'drain', 'resume', 'list', 'claim-ready', 'run-work',
  'presence', 'picture', 'participant-picture', 'participant', 'runtime', 'pair', 'prepare-rotation', 'watch-lease',
  ...leaseActions, ...chatCommands
]);
const notesCommands = ['notes', 'note-history', 'save-notes'];

function failureResponse(error: unknown, deadline: Deadline | undefined) {
  if (error instanceof BoardBusy) return Response.json({ error: error.message }, { status: 503, headers: { 'retry-after': error.timedOut ? '5' : '2' } });
  if (error instanceof ReplyConflict)
    {return Response.json({ error: error.message, latest: error.latest }, { status: 409 });}
  if (error instanceof NotesConflict)
    {return Response.json({ error: error.message, currentVersion: error.version }, { status: 409 });}
  if (deadline?.signal.aborted) return Response.json({ error: 'Timed out waiting for ' + deadline.target }, { status: 408 });
  return Response.json({ error: error instanceof Error ? error.message : 'Invalid request' }, { status: 400 });
}

function required<T>(value: T | undefined | null | '', message: string): T {
  if (value === undefined || value === null || value === '') throw new Error(message);
  return value;
}

/** Parses one local socket request and sends it to the handler its action and credential select. */
export abstract class BoardServiceRequests extends BoardServiceRoutes {
  abstract readonly files?: BoardFiles;
  abstract readonly directMessages?: BoardDirectMessages;
  abstract readonly agentAccess: BoardAgentAccess;
  abstract readonly presence: BoardPresence;
  abstract readonly chats: BoardChats;
  abstract readonly activity: ActivityControls;
  abstract readonly profiles: BoardProfiles;
  abstract readonly browser: BoardBrowser;
  abstract readonly enrollmentInvites: BoardEnrollmentInvites;

  private async healthReader(member: string) {
    const operator = this.config?.boardOperatorUserIds?.includes(member);
    if (!operator || !await this.postAccess(member, this.tasks.forum, 'read'))
      {throw new Error('Service health requires a configured operator with Board access.');}
  }
  private async healthLoad(member?: string) {
    if (member !== undefined) return { visibleHeldAgents: await this.presence.visibleHeld(member) };
    return { host: { ...this.health.hostLoad(), namedBoards: this.spaces?.queueStatus() ?? null } };
  }
  async serviceHealth(member?: string) {
    if (member !== undefined) await this.healthReader(member);
    const resources = await this.health.resources(this.store.db);
    if (member !== undefined && !resources.registryReadable) {
      if (!await this.postAccess(member, this.tasks.forum, 'read')) throw new Error('Board access changed.');
      return { ...resources, ready: false, reports: this.analytics.queue.status(), visibleHeldAgents: null };
    }
    const load = await this.healthLoad(member);
    const storage = resources.storage.kind === 'memory' || resources.storage.databaseBytes !== null;
    const ready = !!this.server && !this.shutdown.signal.aborted && resources.registryReadable && storage;
    return { ...resources, ready, reports: this.analytics.queue.status(), ...load };
  }
  private async healthCommand(call: Parsed) {
    const { authorization, action, args, id } = call;
    if (authorization !== null) throw new Error('This command is unavailable to an assigned agent');
    if (action === 'ready' && args.length !== 1) throw new Error('Use board ready.');
    if (args.length > 2) throw new Error('Use board health [OPERATOR_DISCORD_ID].');
    const health = await this.serviceHealth(id);
    if (action === 'health') return health;
    return health.ready ? { ready: true } : Response.json({ error: 'The Board registry is unavailable.' }, { status: 503, headers: { 'retry-after': '2' } });
  }
  private search({ action, body, authorization, bearer, actor, req }: Call) {
    const { id, query, cursor } = searchOptions(body);
    const scope = { cursor, signal: req.signal };
    if (authorization !== null) {
      if (!bearer || id === 'all') throw new Error('An enrolled worker searches one assigned task.');
      return action === 'directory'
        ? this.assigned.directory(bearer, id, query.text, scope)
        : this.assigned.search(bearer, id, query, scope);
    }
    if (action === 'directory') return this.browser.directory(actor, id, query.text, scope);
    return this.browser.prepareSearch(req.signal).then(() => this.browser.searchLocal(actor, id, query, cursor));
  }
  private async participant({ action, bearer, id, epoch, args, req }: Call) {
    if (!bearer || !id || !epoch || args.length !== 3) throw new Error('Use board participant TASK ACTOR|me --credential-file PATH.');
    const result = await this.analytics.assignedProfile(bearer, id, epoch, req.signal);
    return action === 'participant-picture' ? this.profiles.pictures.response(result) : result;
  }
  private activityCall({ action, body, authorization, bearer, actor, id, signal, args, request }: Call) {
    const cursor = activityCursor(action, body.cursor);
    if (authorization !== null && !bearer) throw new Error('Invalid agent credential');
    const reader = bearer ? { credential: bearer } : { localActor: actor };
    return this.activity.command({ ...reader, context: id ?? '', signal }, args, request, cursor);
  }
  private async recoveryFile({ authorization, bearer, id, epoch, body }: Call & { id: string; epoch: string }) {
    if (authorization !== null && !bearer) throw new Error('Recovered file unavailable.');
    const file = await this.recoveredFile(id, epoch, bearer ? { credential: bearer } : { profile: body.profile });
    return boardFileResponse(file.bytes);
  }
  private claimReadyCall({ authorization, bearer, actor, request, args, waiting, signal, filter }: Call) {
    if (authorization !== null && !bearer) throw new Error('Invalid agent credential');
    return this.claimReady(bearer ? { credential: bearer } : { actor }, { request, from: args.slice(1), wait: waiting, signal, filter });
  }
  private readonly early = new Map<string, Handler>([
    ['files', ({ observed, bearer, request, args }) => fileCommand(this.files, observed ? bearer : undefined, request, args.slice(1))],
    ['inbox', ({ observed, bearer, args, request }) =>
      this.decisions.workerInbox(required(observed && bearer, 'Use an enrolled credential with board inbox.'), args.slice(1), request)],
    ['presence', ({ observed, bearer, args }) => {
      if (!observed || !bearer || args.length !== 1) throw new Error('Use board presence with your enrolled credential.');
      return this.presence.detail(observed.owner, observed.agent, bearer);
    }],
    ['dm', ({ observed, bearer, args, request, signal }) => {
      const { directMessages } = this;
      if (!bearer || !directMessages || !(observed || this.agentAccess.enrollment(bearer, 'reader'))) throw new Error('Board direct messages are unavailable.');
      return directMessages.command(bearer, args.slice(1), request, signal);
    }],
    ['participant', call => this.participant(call)], ['participant-picture', call => this.participant(call)],
    ['search', call => this.search(call)], ['directory', call => this.search(call)],
    ...notesCommands.map(name => [name, ({ actor, authorization, args, request, body }: Call) =>
      required(this.notes, 'Task notes are unavailable.').command({ localActor: actor, authorization, args, request, body: body.noteBody })] as const),
    ['run-work', ({ bearer, args }) => {
      const { runWork } = this;
      if (!bearer || !runWork) throw new Error('Run work requires an enrolled credential and a running swarm.');
      return runWork(bearer, args.slice(1));
    }],
    ['claim-ready', call => this.claimReadyCall(call)]
  ]);
  private picture({ bearer, args, body, request }: Call) {
    const credential = required(bearer, 'Use your enrolled worker credential.');
    const target = 'agent:' + this.decisions.agentIdentity(credential); const who = { credential };
    const command = pictureArguments(args.slice(1));
    const upload = body.pictureUpload;
    if (command?.[0] === 'set' && typeof upload === 'string' && upload.length <= 4 * Math.ceil(maxPictureBytes / 3)) {
      const bytes = Buffer.from(upload, 'base64');
      if (bytes.toString('base64') !== upload) throw new Error('Invalid picture encoding.');
      return this.profiles.edit(target, { kind: 'upload', editor: who, bytes }, request);
    }
    if (command?.[0] === 'pattern') return this.profiles.edit(target, { kind: 'pattern', editor: who, seed: command[1] }, request);
    if (command?.[0] === 'remove') return this.profiles.edit(target, { kind: 'remove', editor: who }, request);
    throw new Error('Use picture set --file IMAGE, picture remove, or picture pattern SEED.');
  }
  private enrollment({ bearer, args, req }: Call) {
    const credential = required(bearer, 'Supply a private credential file.');
    const command = enrollmentArguments(args.slice(1));
    if (command?.[0] === 'prepare') {
      const [, owner, uses, duration, name] = command;
      return this.enrollmentInvites.prepare(credential, { owner, uses, duration, name });
    }
    const invite = req.headers.get('x-diswarm-enrollment');
    if (command?.[0] === 'join' && invite) return this.enrollmentInvites.join(invite, credential, command[1]);
    throw new Error('Use board enrollment prepare or board enrollment join.');
  }
  private readonly late = new Map<string, Handler>([
    ['space', ({ bearer, args, request, body, req }) => {
      const { spaces } = this;
      if (!spaces || !bearer)
        {throw new Error('Named Boards require an enabled forum and an enrolled agent credential.');}
      return spaces.command({ reader: { credential: bearer }, words: args.slice(1), request, cursor: body.cursor, signal: req.signal });
    }],
    ['picture', call => this.picture(call)],
    ['runtime', ({ bearer, id, epoch, args, request }) => {
      if (!bearer || id !== 'set' || typeof epoch !== 'string' || args.length !== 3) throw new Error('Use board runtime set JSON|null --credential-file PATH.');
      return this.profiles.edit('agent:' + this.decisions.agentIdentity(bearer), { kind: 'runtime', editor: { credential: bearer }, raw: epoch }, request);
    }],
    ['enrollment', call => this.enrollment(call)]
  ]);
  private earlyHandler({ action, args, id, epoch }: Call): Handler | undefined {
    if (chatCommands.includes(action)) {
      return ({ bearer, request, signal }) => this.chats.command(required(bearer, 'Use an enrolled agent credential for private chat.'), args, request, signal);
    }
    if (activityCommands.includes(action)) return call => this.activityCall(call);
    if (action === 'recovery-file' && args.length === 3 && id && epoch) return call => this.recoveryFile({ ...call, id, epoch });
    return this.early.get(action);
  }
  private hostCall(call: Call) {
    const { action, args, authorization, bearer, body, actor, request, signal, options, filter, edit } = call;
    const decision = this.decisionRoutes.get(action);
    if (decision) return decision({ bearer: required(bearer, 'Use --credential-file with agent commands.'), body }, args.slice(1));
    if (authorization !== null) throw new Error('This command is unavailable to an assigned agent');
    const host = this.host.get(action);
    if (host) return host({ actor, request, body, signal, options, filter, edit }, args.slice(1));
    const lease = leaseArguments(args);
    if (!lease) throw new Error(boardUsage);
    const [operation, task, term, result] = lease;
    return this.workerControl({ actor, request, action: operation, id: task, epoch: term, result });
  }
  private route(call: Call) {
    const { action, authorization, bearer, args, request, signal, edit, options } = call;
    if (this.transferred() && !managedCommands.has(action))
      {throw new Error('The managed task writer does not support this task command yet.');}
    const early = this.earlyHandler(call);
    if (early) return early(call);
    if (authorization !== null && assignedCommands.includes(action)) {
      const { file: path, remove, after } = options;
      return this.assigned.handle(required(bearer, 'Invalid agent credential'), args, request, { signal, edit, path, remove, after });
    }
    return (this.late.get(action) ?? (() => this.hostCall(call)))(call);
  }
  private requestCall(caller: Caller, body: BoardRequest, deadline: (value: Deadline) => void): Parsed {
    const { args, profile, request } = body;
    const [action = '', id, epoch] = args;
    const actor = `local:${process.getuid?.()}+${profile}`;
    const { bearer, observed } = caller;
    if (bearer && !observed && !['pair', 'space', 'dm'].includes(action) && this.agentAccess.enrollment(bearer, 'reader'))
      {throw new Error('This command is unavailable to a read-only observer.');}
    const options = boardOptions(body);
    const { waitForWork, waitSeconds } = options;
    let signal = caller.req.signal;
    if (waitSeconds !== undefined) {
      const timeout = { signal: AbortSignal.timeout(waitSeconds * 1000), target: listenerWaitTarget(action, id) ?? 'a ready task' };
      deadline(timeout);
      signal = AbortSignal.any([signal, timeout.signal]);
    }
    const waiting = waitForWork === true || waitSeconds !== undefined;
    return { ...caller, body, args, action, id, epoch, actor, request, signal, waiting, options };
  }
  private withFilters(parsed: Parsed): Call {
    const { action, args, body: { labels, state, by, post, unset, conditions, absent }, options: { assignee, entry } } = parsed;
    const filter = taskFilter({ labels: action === 'create' ? undefined : labels, state, by, assignee: action === 'list' ? assignee : undefined, post });
    const edit: LabelCommand = {
      entry,
      changes: labelEdits(action === 'label' ? args.slice(2) : undefined, unset),
      expected: labelEdits(conditions, absent, true)
    };
    return { ...parsed, filter, edit };
  }
  private async dispatch(caller: Caller, deadline: (value: Deadline) => void) {
    const payload = await caller.req.text();
    const size = Buffer.byteLength(payload);
    if (size > planBytes + 32 * 1024) return new Response(null, { status: 413 });
    const body = boardEnvelope(payload, size);
    const [action = ''] = body.args;
    // Keep the diagnostics available when a normal Board table is unreadable.
    const parsed = this.requestCall(caller, body, deadline);
    if (action === 'health' || action === 'ready') return this.healthCommand(parsed);
    return this.route(this.withFilters(parsed));
  }
  protected async boardRequest(req: Request) {
    const authorization = req.headers.get('authorization');
    const bearer = boardBearer(authorization);
    const observed = (bearer && this.agentAccess.enrollment(bearer, 'worker')) || undefined;
    if (observed) this.presence.seen(observed.agent);
    let deadline: Deadline | undefined;
    try {
      const result = await this.dispatch({ req, authorization, bearer, observed }, value => { deadline = value; });
      return result instanceof Response ? result : Response.json(result);
    } catch (error) {
      return failureResponse(error, deadline);
    }
  }
}
