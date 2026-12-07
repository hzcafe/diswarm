import type { ActivityView } from './board-activity.js';
import type { AssignmentAudience } from './board-assigned-work.js';
import type { BoardService } from './board-service.js';
import type { Store } from './store.js';

type Scope =
  | { kind: 'chat'; generation: number }
  | { kind: 'activity'; task: string; filter: ActivityView; audience: AssignmentAudience };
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
const unavailable = () => new Error('This agent presence is unavailable.');

export class BoardPresence {
  private dirty = new Map<string, Observation>();
  private timer?: ReturnType<typeof setTimeout>;
  private sequence = 0;
  private held = new Map<string, number>();
  private latest = new Map<string, number>();
  constructor(
    private store: Store,
    private board: BoardService,
    private operators: readonly string[]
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
  observe(agent: string, ticket: number, scope: Scope, cursor: number | null, matching: boolean, holding = false) {
    const latest = this.latest.get(agent) ?? 0;
    if (ticket < latest) return;
    if (holding) this.held.set(agent, ticket);
    else this.held.delete(agent);
    const record = this.read(agent),
      previous = record.poll;
    const now = Date.now();
    const isNew = ticket !== latest;
    const samePosition =
      previous && previous.cursor === cursor && JSON.stringify(scope) === JSON.stringify(previous.scope);
    const waiting = cursor !== null && matching;
    if (!isNew && samePosition && (previous.waitingSince !== null) === waiting) return;
    this.latest.set(agent, ticket);
    const continuous = samePosition && (!isNew || now - previous.polledAt <= recentPollMs);
    this.save(agent, {
      ...record,
      poll: {
        scope,
        cursor,
        cursorSince: cursor === null ? null : samePosition ? previous.cursorSince : now,
        polledAt: !isNew && previous ? previous.polledAt : now,
        observedAt: now,
        waitingSince: waiting ? ((continuous ? previous.waitingSince : null) ?? now) : null
      }
    });
  }
  endWait(agent: string, ticket: number) {
    if (this.held.get(agent) === ticket) this.held.delete(agent);
  }
  async visibleHeld(member:string) {
    const observed=new Map(this.held);
    const scopes=new Map<string,{agent:string;owner:string;scope:Scope}>();
    const ownerFor=this.store.db.query<{owner:string},[string,string]>('SELECT owner FROM board_agents WHERE forum=? AND agent=?');
    for(const agent of observed.keys()) {
      const enrollment=ownerFor.get(this.forum,agent),poll=this.read(agent).poll;
      if(enrollment && poll) scopes.set(agent,{agent,owner:enrollment.owner,scope:poll.scope});
    }
    const visible=await this.board.listenerHistory.visibleScopes(member,scopes);
    return [...visible].filter(agent=>this.held.get(agent)===observed.get(agent)).length;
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
      .query<Enrollment & { position: number }, (string | number)[]>(sql)
      .all(this.forum, after, ...(admin ? [] : [member]));
    const shown = items.slice(0, 20);
    return { items: shown, next: items.length > 20 ? shown.at(-1)!.position : null };
  }
  async detail(member: string, agent: string, credential?: string) {
    await this.forumAccess(member);
    const enrollment = this.store.db
      .query<Enrollment, [string, string]>('SELECT name,agent,owner FROM board_agents WHERE forum=? AND agent=?')
      .get(this.forum, agent);
    if (!enrollment || (member !== enrollment.owner && !this.operators.includes(member))) throw unavailable();
    const { seenAt, poll } = this.read(agent);
    const ticket = this.latest.get(agent);
    let visible = false;
    if (poll?.scope.kind === 'chat') {
      visible = member === enrollment.owner && this.board.chats.hasConsent(member, agent, poll.scope.generation);
    } else if (poll?.scope.kind === 'activity') {
      visible = await this.board.assigned.canSeePresence(agent, poll.scope.task, poll.scope.audience, member);
    }
    if (credential && this.board.decisions.agentIdentity(credential) !== agent) throw unavailable();
    const reading =
      visible && poll
        ? {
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
          }
        : null;
    return { ...enrollment, seenAt, poll: reading };
  }
}
