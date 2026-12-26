import { cachedPermission } from './board-permissions.js';
import { cursorPage } from './pagination.js';
import type { ActivityView } from './board-activity.js';
import type { AssignmentAudience } from './board-assigned-work.js';
import type { BoardService } from './board-service.js';
import type { Store } from './store.js';

type ChatScope = { kind: 'chat'; generation: number };
type ActivityScope = { kind: 'activity'; task: string; audience: AssignmentAudience };
type Scope = ChatScope | (ActivityScope & { filter: ActivityView });
export type Listener = { agent: string; owner: string; scope: ChatScope | ActivityScope };
interface Poll {
  scope: Scope;
  cursor: number | null;
  cursorSince: number | null;
  polledAt: number;
  observedAt: number;
  waitingSince: number | null;
}
interface Observation {
  seenAt: number | null;
  poll: Poll | null;
}
interface Enrollment {
  agent: string;
  owner: string;
  name: string;
}
export const recentPollMs = 60_000;
export type Observed = { scope: Scope; cursor: number | null; matching: boolean; holding?: boolean };

function sameAs(previous: Poll | null, { scope, cursor }: Observed): previous is Poll {
  return !!previous && previous.cursor === cursor && JSON.stringify(scope) === JSON.stringify(previous.scope);
}
function cursorSince(previous: Poll | null, observed: Observed, now: number) {
  if (observed.cursor === null) return null;
  return sameAs(previous, observed) ? previous.cursorSince : now;
}
function waitingSince(previous: Poll | null, observed: Observed, isNew: boolean, now: number) {
  if (observed.cursor === null || !observed.matching) return null;
  const continuous = sameAs(previous, observed) && (!isNew || now - previous.polledAt <= recentPollMs);
  return (continuous ? previous.waitingSince : null) ?? now;
}
// Returns null when the observation leaves the recorded poll unchanged.
function nextPoll(previous: Poll | null, observed: Observed, isNew: boolean): Poll | null {
  const waiting = observed.cursor !== null && observed.matching;
  if (!isNew && sameAs(previous, observed) && (previous.waitingSince !== null) === waiting) return null;
  const now = Date.now();
  return {
    scope: observed.scope,
    cursor: observed.cursor,
    cursorSince: cursorSince(previous, observed, now),
    polledAt: !isNew && previous ? previous.polledAt : now,
    observedAt: now,
    waitingSince: waitingSince(previous, observed, isNew, now)
  };
}
const unavailable = () => new Error('This agent presence is unavailable.');

export class BoardPresence {
  private readonly dirty = new Map<string, Observation>();
  private timer?: ReturnType<typeof setTimeout>;
  private sequence = 0;
  private readonly held = new Map<string, number>();
  private readonly latest = new Map<string, number>();
  constructor(
    private readonly store: Store,
    private readonly board: BoardService,
    private readonly operators: readonly string[]
  ) {
    store.db.exec(
      `CREATE TABLE IF NOT EXISTS board_agent_presence(forum TEXT NOT NULL, agent TEXT NOT NULL, observation TEXT NOT NULL, PRIMARY KEY(forum,agent));
      CREATE INDEX IF NOT EXISTS board_agent_owner ON board_agents(forum,owner)`
    );
  }
  get forum() {
    return this.board.tasks.forum;
  }
  private read(agent: string): Observation {
    const pending = this.dirty.get(agent);
    if (pending) return pending;
    const row = this.store.db
      .query<
        { observation: string },
        [string, string]
      >('SELECT observation FROM board_agent_presence WHERE forum=? AND agent=?')
      .get(this.forum, agent);
    return row ? JSON.parse(row.observation) : { seenAt: null, poll: null };
  }
  private save(agent: string, value: Observation) {
    this.dirty.set(agent, value);
    this.schedule();
  }
  private schedule() {
    this.timer ??= setTimeout(() => {
      try {
        this.flush();
      } catch (error) {
        console.error('Unable to save Board presence observations:', error);
        this.schedule();
      }
    }, 30_000).unref();
  }
  flush() {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.dirty.size) return;
    this.store.db
      .transaction(() => {
        const save = this.store.db.query(
          'INSERT INTO board_agent_presence VALUES(?,?,?) ON CONFLICT(forum,agent) DO UPDATE SET observation=excluded.observation'
        );
        for (const [agent, record] of this.dirty) save.run(this.forum, agent, JSON.stringify(record));
      })
      .immediate();
    this.dirty.clear();
  }
  seen(agent: string) {
    const record = this.read(agent);
    this.save(agent, { ...record, seenAt: Math.max(record.seenAt ?? 0, Date.now()) });
  }
  // The order is allocated at request arrival. Record the poll only once its cursor and audience have passed validation.
  begin() {
    return ++this.sequence;
  }
  observe(agent: string, ticket: number, observed: Observed) {
    const latest = this.latest.get(agent) ?? 0;
    if (ticket < latest) return;
    if (observed.holding) this.held.set(agent, ticket);
    else this.held.delete(agent);
    const record = this.read(agent);
    const isNew = ticket !== latest;
    const poll = nextPoll(record.poll, observed, isNew);
    if (!poll) return;
    this.latest.set(agent, ticket);
    this.save(agent, { ...record, poll });
  }
  endWait(agent: string, ticket: number) {
    if (this.held.get(agent) === ticket) this.held.delete(agent);
  }
  async visibleHeld(member: string) {
    const ownerFor = this.store.db.query<{ owner: string }, [string, string]>('SELECT owner FROM board_agents WHERE forum=? AND agent=?');
    const observed = [];
    for (const [agent, ticket] of this.held) {
      const enrollment = ownerFor.get(this.forum, agent); const poll = this.read(agent).poll;
      if (enrollment && poll) observed.push({ agent, owner: enrollment.owner, scope: poll.scope, ticket });
    }
    const visible = await this.visibleScopes(member, observed);
    return visible.filter(({ agent, ticket }) => this.held.get(agent) === ticket).length;
  }
  async visibleScopes<T extends Listener>(member: string, listeners: Iterable<T>) {
    const canRead = cachedPermission(async (viewer: string, channel: string) => !!await this.board.postAccess(viewer, channel, 'read'));
    const visible: T[] = [];
    for (const listener of listeners) {
      const { agent, owner, scope } = listener;
      if (scope.kind === 'chat' ? member === owner :
          await this.board.assigned.canSeePresence(agent, scope.task, scope.audience, { viewer: member, access: canRead })) visible.push(listener);
    }
    if (!(await this.board.postAccess(member, this.forum, 'read'))) throw new Error('Board access changed.');
    this.board.checkOpen();
    // A local grant or consent can change while another scope awaits Discord.
    return visible.filter(({ agent, owner, scope }) => this.board.decisions.ownsAgent(owner, agent) &&
      (scope.kind === 'chat' ? this.board.chats.hasConsent(owner, agent, scope.generation) :
        this.board.assigned.presenceBindingCurrent(agent, scope.task, scope.audience)));
  }
  private async forumAccess(member: string) {
    if (!(await this.board.postAccess(member, this.forum, 'read'))) throw unavailable();
    this.board.checkOpen();
  }
  async list(member: string, after: number) {
    if (!Number.isSafeInteger(after) || after < 0) throw unavailable();
    await this.forumAccess(member);
    const admin = this.operators.includes(member);
    const sql =
      'SELECT rowid AS position,name,agent,owner FROM board_agents WHERE forum=? AND rowid>?' +
      (admin ? '' : ' AND owner=?') +
      ' ORDER BY rowid LIMIT 21';
    const items = this.store.db
      .query<Enrollment & { position: number }, Array<string | number>>(sql)
      .all(this.forum, after, ...(admin ? [] : [member]));
    return cursorPage(items, 20, item => item.position);
  }
  private async canSeePoll(member: string, enrollment: Enrollment, poll: Poll | null) {
    if (poll?.scope.kind === 'chat')
      {return member === enrollment.owner && this.board.chats.hasConsent(member, enrollment.agent, poll.scope.generation);}
    if (poll?.scope.kind === 'activity')
      {return this.board.assigned.canSeePresence(enrollment.agent, poll.scope.task, poll.scope.audience, { viewer: member });}
    return false;
  }
  private reading(agent: string, poll: Poll, ticket: number | undefined) {
    return {
      scope:
        poll.scope.kind === 'chat'
          ? { kind: 'chat' as const }
          : {
              kind: 'activity' as const,
              task: poll.scope.task,
              channel: poll.scope.audience.channel,
              filter: poll.scope.filter
            },
      held: ticket !== undefined && this.held.get(agent) === ticket,
      cursor: poll.cursor,
      cursorSince: poll.cursorSince,
      polledAt: poll.polledAt,
      observedAt: poll.observedAt,
      waiting: poll.cursor === null ? null : poll.waitingSince !== null,
      waitingSince: poll.waitingSince
    };
  }
  async detail(member: string, agent: string, credential?: string) {
    await this.forumAccess(member);
    const enrollment = this.store.db
      .query<Enrollment, [string, string]>('SELECT name,agent,owner FROM board_agents WHERE forum=? AND agent=?')
      .get(this.forum, agent);
    if (!enrollment || (member !== enrollment.owner && !this.operators.includes(member))) throw unavailable();
    const { seenAt, poll } = this.read(agent);
    const ticket = this.latest.get(agent);
    const visible = await this.canSeePoll(member, enrollment, poll);
    if (credential && this.board.decisions.agentIdentity(credential) !== agent) throw unavailable();
    return { ...enrollment, seenAt, poll: visible && poll ? this.reading(agent, poll, ticket) : null };
  }
}
