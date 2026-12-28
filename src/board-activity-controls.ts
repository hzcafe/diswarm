import { createHmac, timingSafeEqual } from 'node:crypto';
import {
  activityViews,
  followModes,
  type ActivityPanel,
  type ActivityScope,
  type ActivityView,
  type FollowMode
} from './board-activity.js';
import type { AssignmentAudience } from './board-assigned-work.js';
import type { BoardService } from './board-service.js';

const streams = ['activity-wait', 'activity-poll'];
export const activityCommands = ['activity', 'activity-read', 'activity-follow', ...streams];
export const activityStream = (action: string) => streams.includes(action);
type Reader = { context: string; signal?: AbortSignal } & (
  | { member: string; credential?: never; localActor?: never }
  | { credential: string; member?: never; localActor?: never }
  | { localActor: string; credential?: never; member?: never }
);
interface Viewer {
  actor: string;
  context: string;
}
type Ticket = ReturnType<BoardService['presence']['begin']>;
type Direct = Awaited<ReturnType<NonNullable<BoardService['directMessages']>['prepareAttention']>>;
type Page = ReturnType<BoardService['tasks']['activity']['page']>;
interface Bound { target: string; scopes: ActivityScope[] }
interface Parsed { action: string; target: string; arg?: string; streaming: boolean; mode?: FollowMode; view: ActivityView }
interface Call extends Parsed {
  reader: Reader; request: string; cursor?: string; actor: string; viewer: Viewer;
  panel?: ActivityPanel; agent?: string; ticket?: Ticket; direct?: Direct;
}
interface Shown { scopes: ActivityScope[]; active: ActivityScope[]; ceiling: number; filter: ActivityView; result: Page }
interface PageRequest {
  scopes: ActivityScope[]; active: ActivityScope[]; head: number; point: { view: ActivityView; after?: number };
  audience?: AssignmentAudience;
}
interface Extras {
  sub?: ReturnType<BoardService['tasks']['activity']['subscription']>;
  chat?: ReturnType<BoardService['chats']['attention']>;
  dm?: ReturnType<Direct>;
}
interface Observation { filter: ActivityView; audience?: AssignmentAudience; after: number | null; matching: boolean }

const same = (a: ActivityScope, b: ActivityScope) =>
  a.id === b.id && a.boundary === b.boundary && a.channel === b.channel;
const stale = () => new Error('This Activity control is unavailable. Open Activity again.');

function needsMore({ action, target, arg, streaming, mode }: Omit<Parsed, 'view'>, cursor?: string): boolean {
  if (streaming) return !cursor || Boolean(arg);
  if (action === 'activity-read') return !cursor || (arg !== 'page' && arg !== 'all');
  if (action === 'activity-follow') return (!mode && arg !== 'status') || target === 'all';
  return false;
}

function viewFor(action: string, arg?: string): ActivityView {
  const view = action === 'activity' ? activityViews.find(value => value === (arg ?? 'unread')) : 'unread';
  if (!view) throw new Error('Choose unread, all, mentions, replies or reactions.');
  return view;
}

function named(args: string[]) {
  const [action = '', target, arg] = args;
  if (!target || !activityCommands.includes(action) || args.length > 3)
    {throw new Error('Supply an Activity action and task ID or all.');}
  return { action, target, arg };
}

function parse({ action, target, arg }: ReturnType<typeof named>, cursor?: string): Parsed {
  const streaming = activityStream(action);
  const mode = followModes.find(value => value === arg);
  if (needsMore({ action, target, arg, streaming, mode }, cursor))
    {throw new Error('Supply the Activity page, checkpoint or subscription mode for this action.');}
  return { action, target, arg, streaming, mode, view: viewFor(action, arg) };
}

export class ActivityControls {
  constructor(
    private readonly board: BoardService,
    private readonly checkpointKey: string
  ) {}
  private checkpoint(reader: Viewer, { target, scopes }: Bound, after: number, view: ActivityView) {
    const anchor = this.board.tasks.activity.anchor(after);
    const binding = [this.board.tasks.forum, reader.actor, reader.context, target,
      target === 'all' ? [] : scopes, after, view, anchor];
    const mac = createHmac('sha256', this.checkpointKey).update(JSON.stringify(binding)).digest('base64url');
    return `a1.${view}.${after}.${mac}`;
  }
  private resume(reader: Viewer, bound: Bound, cursor: string | undefined, head: number) {
    if (cursor === undefined) throw stale();
    const [, filter, seq] = cursor.split('.');
    const after = Number(seq);
    const view = activityViews.find(value => value === filter);
    if (!view) throw stale();
    if (!Number.isSafeInteger(after) || after < 0 || after > head) throw stale();
    const expected = Buffer.from(this.checkpoint(reader, bound, after, view));
    const supplied = Buffer.from(cursor);
    if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) throw stale();
    return { after, view };
  }
  async command(reader: Reader, args: string[], request: string, cursor?: string) {
    const call = await this.open(reader, args, request, cursor);
    if (reader.credential && call.target === 'all') throw new Error('An enrolled worker reads Activity for one assigned task.');
    if (call.action === 'activity-wait') return this.wait(call);
    return this.check(call);
  }
  private actorOf(reader: Reader): string {
    if (reader.credential !== undefined) return 'agent:' + this.board.decisions.agentIdentity(reader.credential);
    if (reader.member !== undefined) return 'discord:' + reader.member;
    return reader.localActor;
  }
  private async open(reader: Reader, args: string[], request: string, cursor?: string): Promise<Call> {
    const given = named(args);
    const actor = this.actorOf(reader);
    const parsed = parse(given, cursor);
    const viewer = { actor, context: reader.context };
    const panel = cursor && !parsed.streaming ? this.savedPanel(viewer, parsed, cursor) : undefined;
    const agent = reader.credential ? actor.slice('agent:'.length) : undefined;
    const begins = parsed.streaming || (parsed.action === 'activity' && !cursor);
    const ticket = agent && begins ? this.board.presence.begin() : undefined;
    const direct = await this.direct(reader, parsed, panel);
    return { ...parsed, reader, request, cursor, actor, viewer, panel, agent, ticket, direct };
  }
  private async direct({ member }: Reader, { target, streaming }: Parsed, panel?: ActivityPanel) {
    if (!member || target !== 'all' || streaming || (panel && !panel.directPositions)) return undefined;
    return this.board.directMessages?.prepareAttention(member, panel?.directPositions);
  }
  private savedPanel({ actor, context }: Viewer, { target, action, view }: Parsed, cursor: string): ActivityPanel {
    const saved = this.board.browser.load(actor, context, cursor);
    if (saved.kind !== 'activity' || (saved.task !== target && action !== 'activity-follow')) throw stale();
    if (action === 'activity' && (saved.view !== view || saved.next === null)) throw stale();
    return saved;
  }
  private async wait(call: Call) {
    const { reader: { credential, member, signal }, actor, target, agent, ticket } = call;
    const keys = credential ? this.board.assigned.watchKeys(actor, target) : [target === 'all' ? 'commit' : 'commit:' + target];
    try {
      return await this.board.watch(member ? [...keys, 'member:' + member] : keys, signal ?? new AbortController().signal,
        () => this.check(call));
    } finally {
      if (agent && ticket) this.board.presence.endWait(agent, ticket);
    }
  }
  private async check(call: Call) {
    const { tasks, browser, assigned } = this.board;
    const log = tasks.activity;
    const { reader: { credential, member, context }, target } = call;
    const run = (scopes: ActivityScope[], audience?: AssignmentAudience) => this.run(call, scopes, audience);
    if (credential) {
      return assigned.withActivity(credential, target, (_, audience) => run([log.scope(tasks.get(target))], audience));
    }
    if (member) return browser.withActivityScopes(member, context, target, run);
    const ids = target === 'all' ? log.roots(call.actor) : [target];
    return run(ids.map((id) => log.scope(tasks.get(id))));
  }
  private run(call: Call, scopes: ActivityScope[], audience?: AssignmentAudience) {
    call.reader.signal?.throwIfAborted();
    const { target, panel } = call;
    const head = this.board.tasks.lastSequence(target === 'all' ? undefined : target);
    const point = call.streaming ? this.resume(call.viewer, { target, scopes }, call.cursor, head) : { view: call.view };
    if (call.action === 'activity-follow') return this.follow(call, scopes);
    const active = activeScopes(panel, scopes, target);
    if (call.action === 'activity-read') return this.read(call, active);
    return this.page(call, { scopes, active, head, point, audience });
  }
  private page(call: Call, { scopes, active, head, point, audience }: PageRequest) {
    const { panel } = call;
    const ceiling = panel?.head ?? head;
    const filter = point.view;
    const result = this.board.tasks.activity.page(call.actor, active,
      { view: filter, head: ceiling, before: panel?.next ?? null, after: point.after });
    const seen = { filter, audience, after: point.after ?? null, matching: result.items.length > 0 };
    if (call.action === 'activity-wait' && !result.items.length) {
      this.observe(call, seen, true);
      return undefined;
    }
    const shown = this.present(call, { scopes, active, ceiling, filter, result });
    this.observe(call, seen, false);
    return shown;
  }
  private observe({ agent, ticket, target }: Call, { filter, audience, after, matching }: Observation, held: boolean) {
    if (agent && ticket && audience) {
      this.board.presence.observe(agent, ticket, { scope: { kind: 'activity', task: target, filter, audience }, cursor: after, matching, holding: held });
    }
  }
  private follow(call: Call, scopes: ActivityScope[]) {
    const { tasks } = this.board;
    const log = tasks.activity;
    const { actor, target, panel, mode, request, action, arg, cursor } = call;
    const task = tasks.get(target);
    const current = log.subscription(actor, task);
    const expected = panel?.subscription;
    if (
      panel &&
      (!expected ||
        expected.id !== target ||
        expected.boundary !== current.boundary ||
        !scopes.some((a) => a.id === target))
    )
      {throw stale();}
    if (!mode) return current;
    return tasks.write({ actor, request, input: { action, target, arg, cursor, boundary: current.boundary } }, () =>
      log.setSubscription(actor, task, mode, expected?.revision)
    );
  }
  private read(call: Call, active: ActivityScope[]) {
    const { actor, request, action, target, arg, cursor, panel, direct, reader: { member } } = call;
    if (!panel) throw stale();
    return this.board.tasks.write({ actor, request, input: { action, target, arg, cursor } }, () => {
      const result = this.board.tasks.activity.mark(actor, active, panel, arg === 'all');
      if (member && arg === 'all' && panel.chatHead !== undefined) result.marked += this.board.chats.markAll(member, panel.chatHead);
      if (arg === 'all' && direct) result.marked += direct(true).unread;
      return result;
    });
  }
  private subscriptionFor(call: Call, scopes: ActivityScope[]) {
    const { tasks } = this.board;
    const post = call.target === 'all' ? tasks.inThread(call.reader.context) : tasks.get(call.target);
    return post && scopes.some((s) => s.id === post.id) ? tasks.activity.subscription(call.actor, post) : undefined;
  }
  private attention({ target, panel, direct, reader: { member } }: Call): Pick<Extras, 'chat' | 'dm'> {
    const chat = member && target === 'all' ? this.board.chats.attention(member, undefined, panel?.chatHead) : undefined;
    return { chat, dm: direct?.() };
  }
  private present(call: Call, shown: Shown) {
    const { actor, target, streaming, reader: { context } } = call;
    const { result, ceiling, filter, active } = shown;
    const sub = this.subscriptionFor(call, shown.scopes);
    const { chat, dm } = this.attention(call);
    const capture = panelCapture(call, shown, { sub, chat, dm });
    const handle = streaming && !result.items.length ? null : this.board.browser.save(actor, context, capture);
    const checkpoint = this.checkpoint(call.viewer, { target, scopes: active }, checkpointAfter(streaming, result, ceiling), filter);
    const chatUnread = chat?.unread;
    const dmUnread = dm?.unread;
    const unread = result.unread + (chatUnread ?? 0) + (dmUnread ?? 0);
    return { ...result, unread, dmUnread, chatUnread, subscription: sub, panel: handle,
      next: capture.next === null ? null : handle, checkpoint };
  }
}

function activeScopes(panel: ActivityPanel | undefined, scopes: ActivityScope[], target: string): ActivityScope[] {
  if (!panel) return scopes;
  const active = scopes.filter(a => panel.scopes.some(b => same(a, b)));
  if (target !== 'all' && !active.length) throw stale();
  return active;
}

function checkpointAfter(streaming: boolean, result: Page, ceiling: number): number {
  if (!streaming || !result.more) return ceiling;
  const last = result.items.at(-1)?.event;
  if (last === undefined) throw new Error('This Activity page has more events but no last event.');
  return last;
}

function panelCapture({ target, streaming }: Call, { result, ceiling, filter, active }: Shown, { sub, chat, dm }: Extras): ActivityPanel {
  const last = result.items.at(-1)?.event ?? null;
  return {
    kind: 'activity',
    view: filter,
    task: target,
    head: ceiling,
    next: !streaming && result.more ? last : null,
    chatHead: chat?.head,
    directPositions: dm?.positions,
    shown: result.items.map((i) => i.event),
    scopes: active,
    subscription: sub ? { id: sub.id, boundary: sub.boundary, revision: sub.revision } : undefined
  };
}
