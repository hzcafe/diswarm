import { createHash } from 'node:crypto';
import type { Store } from './store.js';
import type { BoardService } from './board-service.js';

const day = 86_400_000;
const unavailable = () => Error('This participant profile is unavailable.');
const textLimits = { harness: 64, model: 128, host: 128, version: 64, notes: 280 };
type Runtime = Partial<Record<keyof typeof textLimits, string> & { models: string[]; tools: string[] }>;
type RuntimeRow = { revision: number; body: string | null; at: number; reporter: string };
export const profileActor = (id: string) => /^discord:\d{1,20}$/.test(id) || /^agent:[a-zA-Z0-9-]{1,80}$/.test(id);

function runtimeJSON(raw: string) {
  if (Buffer.byteLength(raw) > 32768) throw Error('A runtime description can be at most 32 KiB.');
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    throw Error('Supply a JSON object or null to clear the description.');
  }
  if (data === null) return null;
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw Error('Supply a runtime object or null.');
  const body: Runtime = {};
  for (const key of Object.keys(data).sort()) {
    const v = data[key];
    if (key === 'tools' || key === 'models') {
      if (v == null) continue;
      if (!Array.isArray(v) || v.length > 50 || v.some((i) => typeof i !== 'string' || !i.trim() || i.length > 64))
        throw Error('Use up to 50 names of 1–64 characters for ' + key + '.');
      if (v.length) body[key] = [...new Set(v.map((i) => (i as string).trim()))];
    } else if (Object.hasOwn(textLimits, key)) {
      if (v == null) continue;
      const field = key as keyof typeof textLimits;
      if (typeof v !== 'string' || v.length > textLimits[field]) throw Error('Invalid runtime field ' + key + '.');
      if (v.trim()) body[field] = v.trim();
    } else throw Error('Unknown runtime field. Use harness, model, models, tools, host, version or notes.');
  }
  return Object.keys(body).length ? JSON.stringify(body) : null;
}

export class ProfileActivity {
  readonly authors = new Set<string>();
  private counts = new Map<string, number>();
  private attributions = new Map<string, number>();
  private start = Math.floor(Date.now() / day) - 29;
  private daily = Array<number>(30).fill(0);
  private count = 0;
  private first: number | null = null;
  private last: number | null = null;
  constructor(readonly target: string) {}
  add(actor: string, channel: string, time: number, via?: string | null) {
    this.authors.add(actor);
    if (actor !== this.target) return;
    this.count++;
    if (via) this.attributions.set(via, (this.attributions.get(via) ?? 0) + 1);
    this.counts.set(channel, (this.counts.get(channel) ?? 0) + 1);
    this.first = Math.min(this.first ?? time, time);
    this.last = Math.max(this.last ?? time, time);
    const index = Math.floor(time / day) - this.start;
    if (index >= 0 && index < 30) this.daily[index]!++;
  }
  result() {
    return {
      count: this.count,
      first: this.first,
      last: this.last,
      via: [...this.attributions]
        .map(([profile, count]) => ({ profile, count }))
        .sort((a, b) => b.count - a.count || a.profile.localeCompare(b.profile)),
      channels: [...this.counts]
        .map(([channel, count]) => ({ channel, count }))
        .sort((a, b) => b.count - a.count || a.channel.localeCompare(b.channel)),
      daily: this.daily.map((count, i) => ({
        day: new Date((this.start + i) * day).toISOString().slice(0, 10),
        count
      }))
    };
  }
}

export class BoardProfiles {
  constructor(
    private store: Store,
    private board: BoardService
  ) {
    store.db.exec(`CREATE TABLE IF NOT EXISTS board_agent_runtime(forum TEXT NOT NULL,agent TEXT NOT NULL,
      revision INTEGER NOT NULL, body TEXT, at INTEGER NOT NULL,reporter TEXT NOT NULL, PRIMARY KEY(forum,agent));
      CREATE TABLE IF NOT EXISTS board_agent_runtime_requests(forum TEXT NOT NULL,agent TEXT NOT NULL,
      request TEXT NOT NULL,actor TEXT NOT NULL,digest TEXT NOT NULL,expected INTEGER,revision INTEGER NOT NULL,
      PRIMARY KEY(forum,agent,request))`);
  }
  private agent(id: string) {
    return this.store.db
      .query<
        { agent: string; owner: string; name: string },
        string[]
      >('SELECT agent,owner,name FROM board_agents WHERE forum=? AND agent=?')
      .get(this.board.tasks.forum, id);
  }
  private runtime(agent: string) {
    return this.store.db
      .query<
        RuntimeRow,
        string[]
      >('SELECT revision,body,at,reporter FROM board_agent_runtime WHERE forum=? AND agent=?')
      .get(this.board.tasks.forum, agent);
  }
  visible(viewer: string, actor: string, authors: ReadonlySet<string>) {
    if (!profileActor(actor)) throw unavailable();
    const agent = actor.startsWith('agent:') ? this.agent(actor.slice(6)) : null;
    const own = !!agent && viewer === 'discord:' + agent.owner;
    if ((actor.startsWith('agent:') && !agent) || (actor !== viewer && !own && !authors.has(actor)))
      throw unavailable();
    return { agent, own };
  }
  view(
    viewer: string,
    actor: string,
    authors: ReadonlySet<string>,
    activity: ReturnType<ProfileActivity['result']>,
    label?: string
  ) {
    const { agent, own } = this.visible(viewer, actor, authors);
    const owner = agent ? 'discord:' + agent.owner : null;
    const ownerVisible = owner && (own || viewer === actor || authors.has(owner));
    const invite =
      agent && (own || viewer === actor)
        ? this.store.db
            .query<{ invitation: string; activatedBy: string | null }, string[]>(
              `SELECT i.invitation,d.member AS activatedBy FROM board_invite_enrollments i LEFT JOIN board_enrollment_decisions d
       ON d.forum=i.forum AND d.invitation=i.invitation AND d.state='active' WHERE i.forum=? AND i.agent=?`
            )
            .get(this.board.tasks.forum, agent.agent)
        : null;
    const agents = actor.startsWith('discord:')
      ? this.store.db
          .query<{ agent: string; name: string }, string[]>(
            'SELECT agent,name FROM board_agents WHERE forum=? AND owner=? ORDER BY name,agent'
          )
          .all(this.board.tasks.forum, actor.slice(8))
          .filter((a) => actor === viewer || viewer === 'agent:' + a.agent || authors.has('agent:' + a.agent))
      : [];
    const runtime = agent ? this.runtime(agent.agent) : null;
    return {
      actor,
      name: agent?.name || label || actor,
      picture: this.board.pictures.metadata(actor),
      owner: ownerVisible ? owner : undefined,
      enrollment: invite?.invitation,
      approvedBy: invite?.activatedBy ? 'discord:' + invite.activatedBy : undefined,
      joinedVia: agent && (own || viewer === actor) ? (invite ? 'invitation' : 'host pairing') : undefined,
      agents,
      activity,
      runtime: runtime?.body
        ? {
            reportedAt: runtime.at,
            reportedBy: runtime.reporter === actor ? 'worker' : 'owner',
            fields: JSON.parse(runtime.body) as Runtime
          }
        : null,
      editable: agent !== null && own && this.board.decisions.ownsAgent(agent.owner, agent.agent),
      revision: runtime?.revision ?? 0
    };
  }
  async change(
    who: { member: string } | { credential: string },
    target: string,
    raw: string,
    request: string,
    expected?: number
  ) {
    const row = this.agent(target.slice(6)),
      forum = this.board.tasks.forum;
    if (!target.startsWith('agent:') || !row || !request || request.length > 160) throw unavailable();
    const identify = () => {
      if ('credential' in who) {
        const pair = this.board.decisions.agentEnrollment(who.credential);
        if (pair.agent !== row.agent) throw unavailable();
        return { actor: target, version: pair.accessVersion };
      }
      if (who.member !== row.owner || !this.board.decisions.ownsAgent(who.member, row.agent)) throw unavailable();
      return { actor: 'discord:' + who.member, version: 0 };
    };
    const before = identify();
    if (!(await this.board.postAccess(row.owner, forum, 'write'))) throw unavailable();
    const body = runtimeJSON(raw),
      digest = createHash('sha256')
        .update(body ?? 'null')
        .digest('hex');
    return this.store.db
      .transaction(() => {
        if (identify().version !== before.version) throw unavailable();
        const db = this.store.db;
        const prior = db
          .query<
            { digest: string; actor: string; expected: number | null; revision: number },
            string[]
          >('SELECT digest,actor,expected,revision FROM board_agent_runtime_requests WHERE forum=? AND agent=? AND request=?')
          .get(forum, row.agent, request);
        if (prior) {
          if (prior.digest !== digest || prior.expected !== (expected ?? null) || prior.actor !== before.actor)
            throw Error('This request already described a different change.');
          return { actor: target, appliedRevision: prior.revision };
        }
        const current = this.runtime(row.agent);
        if (expected !== undefined && expected !== (current?.revision ?? 0))
          throw Error('The description changed. Open the profile again.');
        const revision = (current?.revision ?? 0) + 1;
        db.query(
          'INSERT INTO board_agent_runtime VALUES(?,?,?,?,?,?) ON CONFLICT(forum,agent) DO UPDATE SET revision=excluded.revision,body=excluded.body,at=excluded.at,reporter=excluded.reporter'
        ).run(forum, row.agent, revision, body, Date.now(), before.actor);
        db.query('INSERT INTO board_agent_runtime_requests VALUES(?,?,?,?,?,?,?)').run(
          forum,
          row.agent,
          request,
          before.actor,
          digest,
          expected ?? null,
          revision
        );
        return { actor: target, appliedRevision: revision };
      })
      .immediate();
  }
}
export type ParticipantProfile = ReturnType<BoardProfiles['view']>;
