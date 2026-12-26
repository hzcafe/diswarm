import { z } from 'zod';
import { BoardPictures, type PictureChange } from './board-pictures.js';
import { sha256Hex } from './digest.js';
import type { Store } from './store.js';
import type { BoardService } from './board-service.js';

const day = 86_400_000;
const unavailable = () => new Error('This participant profile is unavailable.');
const names = z.array(z.string().max(64).trim().min(1)).max(50).transform(items => [...new Set(items)]);
const text = (limit: number) => z.string().max(limit).trim();
const runtimeFields = z.object({
  harness: text(64), host: text(128), model: text(128), models: names, notes: text(280), tools: names, version: text(64)
});
const runtimeKey = runtimeFields.keyof();
const storedRuntime = runtimeFields.partial();
type RuntimeRow = { revision: number; body: string | null; at: number; reporter: string };
type Credential = { credential: string };
type Edit =
  | { kind: 'runtime'; raw: string; editor: Credential | { member: string } }
  | (PictureChange & { editor: Credential | { member: string; profile: () => Promise<{ actor: string }> } });
type Receipt = { editor: string; digest: string; expected: number | null; revision: number };

export const profileActor = (id: string) => /^discord:\d{1,20}$/.test(id) || /^agent:[a-zA-Z0-9-]{1,80}$/.test(id);

function isRuntimeObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function runtimeChange(raw: string) {
  if (Buffer.byteLength(raw) > 32768) throw new Error('A runtime description can be at most 32 KiB.');
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error('Supply a JSON object or null to clear the description.');
  }
  const obj = data ?? {};
  if (!isRuntimeObject(obj)) throw new Error('Supply a runtime object or null.');
  const fields: Record<string, string | string[]> = {};
  for (const key of Object.keys(obj).sort()) {
    const field = runtimeKey.safeParse(key);
    if (!field.success) throw new Error('Unknown runtime field. Use harness, model, models, tools, host, version or notes.');
    const value = obj[key];
    if (value === null) continue;
    const result = runtimeFields.shape[field.data].safeParse(value);
    if (!result.success) {throw new Error(runtimeFields.shape[field.data] === names
      ? 'Use up to 50 names of 1–64 characters for ' + key + '.' : 'Invalid runtime field ' + key + '.');}
    if (result.data.length) fields[key] = result.data;
  }
  const body = Object.keys(fields).length ? JSON.stringify(fields) : null;
  return { body, digest: sha256Hex(body ?? 'null') };
}

export class ProfileActivity {
  readonly authors = new Set<string>();
  private readonly counts = new Map<string, number>();
  private readonly attributions = new Map<string, number>();
  private readonly start = Math.floor(Date.now() / day) - 29;
  private readonly daily = Array<number>(30).fill(0);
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
  readonly pictures: BoardPictures;
  constructor(
    private readonly store: Store,
    private readonly board: BoardService,
    private readonly operators: readonly string[]
  ) {
    this.pictures = new BoardPictures(store, board.tasks.forum);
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
  private visible(viewer: string, actor: string, authors: ReadonlySet<string>) {
    if (!profileActor(actor)) throw unavailable();
    const agent = actor.startsWith('agent:') ? this.agent(actor.slice(6)) : null;
    const own = !!agent && viewer === 'discord:' + agent.owner;
    if ((actor.startsWith('agent:') && !agent) || (actor !== viewer && !own && !authors.has(actor)))
      {throw unavailable();}
    return { agent, own };
  }
  async visibleName(viewer: string, actor: string, authors: ReadonlySet<string>) {
    this.visible(viewer, actor, authors);
    if (actor.startsWith('discord:')) return (await this.board.directoryNames('actor', actor.slice(8)))[0];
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
      picture: this.pictures.metadata(actor),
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
            fields: storedRuntime.parse(JSON.parse(runtime.body))
          }
        : null,
      editable: agent !== null && own && this.board.decisions.ownsAgent(agent.owner, agent.agent),
      revision: runtime?.revision ?? 0
    };
  }
  canEditPicture(member: string, target: string) {
    return (
      !this.board.memberAccess.status(member).suspended &&
      (target === 'discord:' + member ||
        this.operators.includes(member) ||
        (target.startsWith('agent:') && this.board.decisions.ownsAgent(member, target.slice(6))))
    );
  }
  async edit(target: string, edit: Edit, request: string, expected?: number) {
    const { editor, kind } = edit;
    const denied = kind === 'runtime' ? unavailable : () => new Error('This picture is unavailable.');
    if (!request || request.length > 160) throw denied();
    const agent = kind === 'runtime' && target.startsWith('agent:') ? this.agent(target.slice(6)) : null;
    if (kind === 'runtime' && !agent) throw denied();

    const identify = () => {
      if ('credential' in editor) {
        const pair = this.board.decisions.agentEnrollment(editor.credential);
        if ('agent:' + pair.agent !== target) throw denied();
        return { actor: target, member: agent?.owner ?? pair.owner, version: pair.accessVersion };
      }
      const { member } = editor;
      if (agent) {
        if (member !== agent.owner || !this.board.decisions.ownsAgent(member, agent.agent)) throw denied();
        return { actor: 'discord:' + member, member, version: 0 };
      }
      if (!this.canEditPicture(member, target)) throw denied();
      return { actor: 'discord:' + member, member, version: this.board.memberAccess.status(member).version };
    };
    const before = identify();
    const recheck = () => {
      if (identify().version !== before.version) throw denied();
    };
    const access = async () => {
      if (!await this.board.postAccess(before.member, this.board.tasks.forum, 'write')) throw denied();
      if ('profile' in editor && (await editor.profile()).actor !== target) throw denied();
      if (kind !== 'runtime') recheck();
    };
    await access();
    const change = edit.kind === 'runtime' ? runtimeChange(edit.raw) : await this.pictures.prepare(edit);
    if (kind !== 'runtime') await access();
    return this.store.db.transaction(() => {
      recheck();
      return this.apply(target, before.actor, change, request, expected);
    }).immediate();
  }
  private apply(
    target: string, editor: string, change: ReturnType<typeof runtimeChange> | Awaited<ReturnType<BoardPictures['prepare']>>,
    request: string, expected?: number
  ) {
    const db = this.store.db; const forum = this.board.tasks.forum;
    const runtime = 'body' in change;
    const key = [forum, runtime ? target.slice(6) : target, request] as const;
    const prior = db.query<Receipt, [string, string, string]>(runtime
      ? 'SELECT actor AS editor,digest,expected,revision FROM board_agent_runtime_requests WHERE forum=? AND agent=? AND request=?'
      : 'SELECT editor,change AS digest,expected,revision FROM board_picture_changes WHERE forum=? AND target=? AND request=?'
    ).get(...key);
    if (prior) {
      if (prior.editor !== editor || prior.digest !== change.digest || prior.expected !== (expected ?? null))
        {throw new Error(runtime ? 'This request already described a different change.' : 'This request already changed a different picture.');}
      return { actor: target, appliedRevision: prior.revision };
    }
    const revision = (runtime ? this.runtime(key[1])?.revision ?? 0 : this.pictures.metadata(target).revision) + 1;
    if (expected !== undefined && expected !== revision - 1)
      {throw new Error('The ' + (runtime ? 'description' : 'picture') + ' changed. Open the profile again.');}
    const values = [...key, editor, change.digest, expected ?? null, revision] as const;
    if (runtime) {
      db.query(
        `INSERT INTO board_agent_runtime VALUES(?,?,?,?,?,?) ON CONFLICT(forum,agent) DO UPDATE SET
         revision=excluded.revision,body=excluded.body,at=excluded.at,reporter=excluded.reporter`
      ).run(forum, key[1], revision, change.body, Date.now(), editor);
      db.query('INSERT INTO board_agent_runtime_requests VALUES(?,?,?,?,?,?,?)').run(...values);
    } else {
      this.pictures.save(target, revision, change);
      db.query('INSERT INTO board_picture_changes VALUES(?,?,?,?,?,?,?,?)').run(...values, Date.now());
    }
    return { actor: target, appliedRevision: revision };
  }
}
export type ParticipantProfile = ReturnType<BoardProfiles['view']>;
