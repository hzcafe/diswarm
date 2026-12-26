import { randomBytes } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, unlinkSync } from 'node:fs';
import { dirname } from 'node:path';
import { BoardEvidenceFull } from './artifacts.js';
import { ActivityControls } from './board-activity-controls.js';
import { BoardAgentAccess } from './board-agent-access.js';
import { BoardAnalytics } from './board-analytics.js';
import { BoardAssignedWork } from './board-assigned-work.js';
import { BoardBrowser } from './board-browser.js';
import { BoardChats } from './board-chats.js';
import { BoardDecisions, type DecisionAccess } from './board-decisions.js';
import { BoardDirectMessages } from './board-direct-messages.js';
import { BoardEnrollmentInvites } from './board-enrollment-invites.js';
import { filesUpload } from './board-file-commands.js';
import { dmUpload } from './board-file-transfer.js';
import { BoardFiles } from './board-files.js';
import { BoardListenerHistory } from './board-listener-history.js';
import { ManagedTaskWriter } from './board-managed-writer.js';
import { BoardMemberAccess } from './board-member-access.js';
import { BoardNotes } from './board-notes.js';
import type { InboxNoticeSender } from './board-notices.js';
import { BoardPlans } from './board-plans.js';
import { BoardPresence } from './board-presence.js';
import { BoardProfiles } from './board-profiles.js';
import { boardProtocol } from './board-protocol.js';
import { publicationTable } from './board-publication.js';
import { BoardReplyCorrections } from './board-reply-corrections.js';
import { boardUsage } from './board-request.js';
import type { ServiceConfig } from './board-service-base.js';
import { BoardServiceRequests } from './board-service-requests.js';
import { socketPath } from './board-service-socket.js';
import { refreshTaskCards, taskCardChanged } from './board-service-startup.js';
import { BoardSpaces } from './board-spaces.js';
import { TaskBoard } from './board.js';
import { boundedBody } from './bounded-stream.js';
import { defaultArtifacts } from './config.js';
import { memberCheckedAccess } from './decision-access.js';
import type { Store } from './store.js';

export { boardCard, isCardLaunch, nativeCardControls } from './board-service-card.js';
export { agentCredential, boardSocketRequest, socketPath } from './board-service-socket.js';
export { boardCli } from './board-service-cli.js';
export { BoardEvidenceFull, boardUsage };

type ServiceArgs = [
  store: Store,
  forum: string,
  flush: () => void,
  config?: ServiceConfig,
  discordAccess?: DecisionAccess,
  sendNotice?: InboxNoticeSender,
  directoryNames?: (kind: 'actor' | 'post', id: string) => Promise<string[]>
];
const bodyLimit = 4 * 1024 * 1024;

const artifactLimits = (config?: ServiceConfig) => config?.artifacts ?? defaultArtifacts;

function boardFiles(store: Store, board: BoardService, config?: ServiceConfig) {
  const artifacts = artifactLimits(config);
  if (!config?.boardFileQuotaBytes || !artifacts.enabled) return undefined;
  return new BoardFiles(store, board, config.allowedUserIds ?? [], { quota: config.boardFileQuotaBytes, max: artifacts.maxFileBytes });
}

function boardDirectMessages(store: Store, board: BoardService, notify: (key: string) => void, config?: ServiceConfig) {
  if (!config?.boardDirectMessages) return undefined;
  return new BoardDirectMessages(store, board, { people: config.allowedUserIds ?? [], operators: config.boardOperatorUserIds ?? [] },
    { artifacts: config.artifacts, notify });
}

function audiences(config?: ServiceConfig) {
  return { people: config?.allowedUserIds ?? [], operators: config?.boardOperatorUserIds ?? [] };
}


function prepareSocket(dir: string) {
  const unix = socketPath(dir);
  mkdirSync(dirname(unix), { recursive: true, mode: 0o700 });
  chmodSync(dirname(unix), 0o700);
  if (lstatSync(unix, { throwIfNoEntry: false })?.isSocket()) unlinkSync(unix);
  return unix;
}

async function boundedRequest(req: Request) {
  const length = req.headers.get('content-length');
  if (length && Number(length) > bodyLimit) return undefined;
  if (length) return req;
  try {
    return new Request(req, { method: req.method, body: new Uint8Array(await boundedBody(req, bodyLimit)) });
  } catch {
    return undefined;
  }
}

export class BoardService extends BoardServiceRequests {
  readonly tasks: TaskBoard;
  readonly chats: BoardChats;
  readonly files?: BoardFiles;
  readonly directMessages?: BoardDirectMessages;
  readonly activity: ActivityControls;
  readonly plans: BoardPlans;
  readonly browser: BoardBrowser;
  readonly corrections: BoardReplyCorrections;
  readonly assigned: BoardAssignedWork;
  readonly decisions: BoardDecisions;
  readonly enrollmentInvites: BoardEnrollmentInvites;
  readonly agentAccess: BoardAgentAccess;
  readonly memberAccess: BoardMemberAccess;
  readonly postAccess: DecisionAccess;
  readonly presence: BoardPresence;
  readonly profiles: BoardProfiles;
  readonly analytics: BoardAnalytics;
  readonly listenerHistory: BoardListenerHistory;
  readonly directoryNames: (kind: 'actor' | 'post', id: string) => Promise<string[]>;
  protected readonly secret: string;
  protected readonly managed: ManagedTaskWriter;
  constructor(...[store, forum, flush, config, discordAccess = async () => false, sendNotice, directoryNames = async () => []]: ServiceArgs) {
    super(store, flush, config);
    this.directoryNames = directoryNames;
    const { people, operators } = audiences(config);
    this.memberAccess = new BoardMemberAccess(store, forum, this, {
      members: people, operators, changed: (member, agents, suspended) => this.memberChanged(member, agents, suspended)
    });
    this.postAccess = memberCheckedAccess(member => this.memberAccess.status(member), discordAccess);
    const card = { store, forum, card: this.taskCard.bind(this) };
    this.tasks = new TaskBoard(store, forum, (task, detachedPost) => taskCardChanged(card, task, detachedPost),
      { now: Date.now, ownsAgent: (owner, id) => this.decisions.ownsAgent(owner, id) });
    publicationTable(store);
    this.plans = new BoardPlans(store, this);
    this.browser = new BoardBrowser(store, this);
    this.assigned = new BoardAssignedWork(this);
    this.decisions = new BoardDecisions(store, this, { postAccess: this.postAccess, flush: this.flush, sendNotice });
    this.enrollmentInvites = new BoardEnrollmentInvites(store, this, people, operators);
    this.agentAccess = new BoardAgentAccess(store, this, operators, people);
    this.profiles = new BoardProfiles(store, this, operators);
    this.presence = new BoardPresence(store, this, operators);
    this.listenerHistory = new BoardListenerHistory(store, this, operators);
    this.files = boardFiles(store, this, config);
    this.directMessages = boardDirectMessages(store, this, key => this.changed.dispatchEvent(new Event(key)), config);
    this.chats = new BoardChats(store, this, (agent) => this.changed.dispatchEvent(new Event('chat:' + agent)));
    this.analytics = new BoardAnalytics(store, this, operators);
    this.decisions.credentialChanged = (id) => this.credentialChanged(id);
    const key = `board-secret:${forum}`;
    this.notified = this.tasks.lastSequence();
    this.secret = store.getMeta(key) ?? randomBytes(32).toString('hex');
    store.setMeta(key, this.secret);
    this.managed = new ManagedTaskWriter({
      store, tasks: this.tasks, secret: this.secret, committed: (tasks) => this.nativeChanged(tasks), limits: artifactLimits(config)
    });
    this.corrections = new BoardReplyCorrections(store, this, this.managed);
    this.activity = new ActivityControls(this, this.secret);
    if (!this.sourceFenced()) refreshTaskCards({ store, tasks: this.tasks, card: this.taskCard.bind(this), config });
  }
  protected service(): BoardService {
    return this;
  }
  private memberChanged(member: string, agents: Iterable<string>, suspended: boolean) {
    this.changed.dispatchEvent(new Event('member:' + member));
    this.changed.dispatchEvent(new Event('dm-access:discord:' + member));
    if (this.config?.boardOperatorUserIds?.includes(member)) this.changed.dispatchEvent(new Event('dm-observers'));
    for (const agent of agents) this.decisions.credentialChanged?.(agent);
    if (!suspended) this.onMemberReinstated?.();
  }
  private credentialChanged(id: string) {
    this.changed.dispatchEvent(new Event('credential:agent:' + id));
    this.changed.dispatchEvent(new Event('dm-access:agent:' + id));
    this.changed.dispatchEvent(new Event('dm-observers'));
  }
  private upload(path: string, req: Request) {
    const { directMessages, files } = this;
    if (path === '/dm/attachment' && directMessages) return this.health.during('uploads', () => dmUpload(req, directMessages));
    if (path === '/files/attachment' && files) return this.health.during('uploads', () => filesUpload(req, files));
    return undefined;
  }
  private async serve(req: Request, maxRequestBodySize: number) {
    const path = new URL(req.url).pathname;
    const upload = this.upload(path, req);
    if (upload) return upload;
    const { spaces } = this;
    const bounded = maxRequestBodySize > bodyLimit && req.body ? await boundedRequest(req) : req;
    if (!bounded) return new Response(null, { status: 413 });
    if (path.startsWith('/sdk/')) return spaces ? boardProtocol(this, spaces, bounded) : new Response(null, { status: 404 });
    if (bounded.method !== 'POST' || path !== '/board') return new Response(null, { status: 404 });
    return this.boardRequest(bounded);
  }
  private openFeatures(dir: string) {
    const { config } = this;
    const { people, operators } = audiences(config);
    if (config?.boardSpaces) this.spaces = new BoardSpaces({ store: this.store, board: this, dir, operators, allowedPeople: people });
    if (config?.boardNotes !== false) this.notes = new BoardNotes(this.store, this, dir);
  }
  listen(dir: string): void {
    this.openFeatures(dir);
    const unix = prepareSocket(dir);
    const maxRequestBodySize = Math.max(bodyLimit, this.directMessages?.fileLimit ?? 0, this.files?.fileLimit ?? 0);
    // Bun honors the listener timeout on Unix sockets but declares it only for TCP.
    const timeouts = { idleTimeout: 0 };
    const listener: { unix: string } = { unix, ...timeouts };
    this.server = Bun.serve({
      ...listener,
      maxRequestBodySize,
      fetch: req => this.health.handle(() => this.serve(req, maxRequestBodySize))
    });
    this.listenerHistory.start();
    this.decisions.notices.start();
    this.tasks.expire();
    this.schedule();
    this.flush();
  }
  async close(): Promise<void> {
    this.shutdown.abort();
    this.listenerHistory.stop();
    await Promise.all([
      this.server?.stop(true),
      this.analytics.close(),
      this.managed.close(),
      this.decisions.notices.close(),
      this.notes?.close(),
      this.spaces?.close()
    ]);
    this.presence.flush();
    clearTimeout(this.timer);
  }
}
