import { createHmac, timingSafeEqual } from 'node:crypto';
import {
  activityViews,
  type ActivityPanel,
  type ActivityScope,
  type ActivityView,
  type FollowMode
} from './board-activity.js';
import type { AssignmentAudience } from './board-assigned-work.js';
import type { BoardService } from './board-service.js';

export const activityCommands = ['activity', 'activity-read', 'activity-follow', 'activity-wait', 'activity-poll'];
type Reader = { context: string; signal?: AbortSignal } & (
  | { member: string; credential?: never; localActor?: never }
  | { credential: string; member?: never; localActor?: never }
  | { localActor: string; credential?: never; member?: never }
);
interface Viewer {
  actor: string;
  context: string;
}
const same = (a: ActivityScope, b: ActivityScope) =>
  a.id === b.id && a.boundary === b.boundary && a.channel === b.channel;
const stale = () => new Error('This Activity control is unavailable. Open Activity again.');

export class ActivityControls {
  constructor(
    private board: BoardService,
    private checkpointKey: string
  ) {}
  private checkpoint(reader: Viewer, target: string, scopes: ActivityScope[], after: number, view: ActivityView) {
    const anchor = this.board.tasks.activity.anchor(after);
    const binding = [
      this.board.tasks.forum,
      reader.actor,
      reader.context,
      target,
      target === 'all' ? [] : scopes,
      after,
      view,
      anchor
    ];
    return (
      'a1.' +
      view +
      '.' +
      after +
      '.' +
      createHmac('sha256', this.checkpointKey).update(JSON.stringify(binding)).digest('base64url')
    );
  }
  private resume(reader: Viewer, target: string, scopes: ActivityScope[], cursor: string, head: number) {
    const [, filter, seq] = cursor.split('.'),
      after = Number(seq),
      view = filter as ActivityView;
    if (!activityViews.includes(view)) throw stale();
    if (!Number.isSafeInteger(after) || after < 0 || after > head) throw stale();
    const expected = Buffer.from(this.checkpoint(reader, target, scopes, after, view)),
      supplied = Buffer.from(cursor);
    if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) throw stale();
    return { after, view };
  }
  async command(reader: Reader, args: string[], request: string, cursor?: string) {
    const [action, target, arg] = args;
    if (!target || !activityCommands.includes(action!) || args.length > 3)
      throw new Error('Supply an Activity action and task ID or all.');
    const { tasks, browser, assigned } = this.board,
      log = tasks.activity,
      { context, credential, member, signal } = reader;
    const actor =
      credential !== undefined
        ? 'agent:' + this.board.decisions.agentIdentity(credential)
        : member !== undefined
          ? 'discord:' + member
          : reader.localActor!;
    const viewer = { actor, context };
    const streaming = action === 'activity-wait' || action === 'activity-poll';
    if (
      (streaming && (!cursor || arg)) ||
      (action === 'activity-read' && (!cursor || (arg !== 'page' && arg !== 'all'))) ||
      (action === 'activity-follow' && (!['follow', 'mute', 'auto', 'status'].includes(arg ?? '') || target === 'all'))
    )
      throw new Error('Supply the Activity page, checkpoint or subscription mode for this action.');
    const view = (arg ?? 'unread') as ActivityView;
    if (action === 'activity' && !activityViews.includes(view))
      throw new Error('Choose unread, all, mentions, replies or reactions.');
    const saved = cursor && !streaming ? browser.load(actor, context, cursor) : undefined;
    if (saved && (saved.kind !== 'activity' || (saved.task !== target && action !== 'activity-follow'))) throw stale();
    const panel = saved?.kind === 'activity' ? saved : undefined;
    if (cursor && !streaming && !panel) throw stale();
    if (action === 'activity' && panel && (panel.view !== view || panel.next === null)) throw stale();
    const agent = credential ? actor.slice('agent:'.length) : undefined;
    const ticket = agent && (streaming || (action === 'activity' && !cursor)) ? this.board.presence.begin() : undefined;
    const direct=member && target==='all' && !streaming && (!panel || panel.directPositions) ?
      await this.board.directMessages?.prepareAttention(member,panel?.directPositions) : undefined;
    const run = (scopes: ActivityScope[], audience?: AssignmentAudience) => {
      signal?.throwIfAborted();
      const head = tasks.lastSequence(target === 'all' ? undefined : target);
      const point = streaming ? this.resume(viewer, target, scopes, cursor!, head) : undefined;
      if (
        target !== 'all' &&
        panel &&
        action !== 'activity-follow' &&
        !scopes.some((a) => panel.scopes.some((b) => same(a, b)))
      )
        throw stale();
      if (action === 'activity-follow') {
        const task = tasks.get(target),
          current = log.subscription(actor, task),
          expected = panel?.subscription;
        if (
          panel &&
          (!expected ||
            expected.id !== target ||
            expected.boundary !== current.boundary ||
            !scopes.some((a) => a.id === target))
        )
          throw stale();
        if (arg === 'status') return current;
        return tasks.write(actor, request, { action, target, arg, cursor, boundary: current.boundary }, () =>
          log.setSubscription(actor, task, arg as FollowMode, expected?.revision)
        );
      }
      if (action === 'activity-read') {
        if (!panel) throw stale();
        const allowed = scopes.filter((a) => panel.scopes.some((b) => same(a, b)));
        return tasks.write(actor, request, { action, target, arg, cursor }, () => {
          const result=log.mark(actor, allowed, panel, arg === 'all');
          if(member && arg==='all' && panel.chatHead!==undefined)result.marked+=this.board.chats.markAll(member,panel.chatHead);
          if(arg==='all' && direct) result.marked+=direct(true).unread;
          return result;
        });
      }
      const active = panel ? scopes.filter((a) => panel.scopes.some((b) => same(a, b))) : scopes;
      const ceiling = panel?.head ?? head,
        before = panel?.next ?? null;
      const filter = point?.view ?? view;
      const result = log.page(actor, active, filter, ceiling, before, point?.after);
      const observe = (held: boolean) => {
        if (agent && ticket && audience) {
          this.board.presence.observe(agent, ticket, { kind: 'activity', task: target, filter, audience },
            point?.after ?? null, result.items.length > 0, held);
        }
      };
      if (action === 'activity-wait' && !result.items.length) {
        observe(true);
        return undefined;
      }
      const last = result.items.at(-1)?.event ?? null,
        post = target === 'all' ? tasks.inThread(context) : tasks.get(target);
      const sub = post && scopes.some((s) => s.id === post.id) ? log.subscription(actor, post) : undefined;
      const chat=member && target==='all'?this.board.chats.attention(member,undefined,panel?.chatHead):undefined;
      const dm=direct?.();
      const capture: ActivityPanel = {
        kind: 'activity',
        view: filter,
        task: target,
        head: ceiling,
        next: !streaming && result.more ? last : null,
        chatHead:chat?.head,
        directPositions:dm?.positions,
        shown: result.items.map((i) => i.event),
        scopes: active,
        subscription: sub ? { id: sub.id, boundary: sub.boundary, revision: sub.revision } : undefined
      };
      const handle = streaming && !result.items.length ? null : browser.save(actor, context, capture);
      const checkpoint = this.checkpoint(viewer, target, active, streaming && result.more ? last! : ceiling, filter);
      observe(false);
      return { ...result, unread:result.unread+(chat?.unread??0)+(dm?.unread??0),dmUnread:dm?.unread,chatUnread:chat?.unread, subscription: sub, panel: handle, next: capture.next === null ? null : handle, checkpoint };
    };
    const check = async () => {
      if (credential) {
        if (target === 'all') throw new Error('An enrolled worker reads Activity for one assigned task.');
        return assigned.withActivity(credential, target, (_, audience) => run([log.scope(tasks.get(target))], audience));
      }
      if (member) return browser.withActivityScopes(member, context, target, run);
      const ids = target === 'all' ? log.roots(actor) : [target];
      return run(ids.map((id) => log.scope(tasks.get(id))));
    };
    if (action === 'activity-wait') {
      if (credential && target === 'all') throw new Error('An enrolled worker reads Activity for one assigned task.');
      const keys = credential ? assigned.watchKeys(actor, target) : [target === 'all' ? 'commit' : 'commit:' + target];
      try {
        return await this.board.watch(member?[...keys,'member:'+member]:keys, signal ?? new AbortController().signal, check);
      } finally {
        if (agent && ticket) this.board.presence.endWait(agent, ticket);
      }
    }
    return check();
  }
}
