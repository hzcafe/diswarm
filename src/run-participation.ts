import { randomUUID } from 'node:crypto';
import type { Bridge } from './bridge.js';
import type { BoardService } from './board-service.js';
import { swarmLaunchVersion } from './config.js';
import { candidateFile, discussionFile } from './swarm-provider.js';

type Invitation = {
  id: string;
  run: string;
  task: string;
  agent: string;
  owner: string;
  accepted: number;
  revoked: number;
  launcher: string;
  origin: string;
  originTask: string;
  originBoundary: string;
  channel: string;
  boundary: string;
  phase: string;
  deadline: number;
  version: string;
  revision: string;
};
type Guest = { worker: string; invitation: string; heartbeat: number; hash: string | null };
type Launch = (
  actor: string,
  request: string,
  channel: string,
  task: string,
  epoch: number,
  version: string,
  mode: 'pair' | 'review',
  run: string,
  attach?: (worker: string) => void
) => void | Promise<void>;
class InvitationUnavailable extends Error {
  constructor() {
    super('This run invitation or task is unavailable.');
  }
}
const unavailable = () => new InvitationUnavailable();
const inviteQuery = `SELECT i.*,r.actor AS launcher,r.channel AS origin,r.task AS originTask,r.boundary AS originBoundary,
  r.phase,r.deadline,r.version,r.revision,t.channel,t.boundary FROM board_run_invites i
  JOIN board_runs r ON i.run=r.id JOIN board_run_tasks t ON t.run=i.run AND t.task=i.task WHERE r.forum=?`;
// A worker must renew independently of the host. Renewing the underlying Board lease cannot extend this deadline.
const heartbeatMs = 5 * 60_000;

export class RunParticipation {
  constructor(
    private bridge: Bridge,
    private board: BoardService,
    private launch: Launch,
    private wake: () => void
  ) {
    this.db.exec(`CREATE TABLE IF NOT EXISTS board_run_invites(
      id TEXT PRIMARY KEY,run TEXT NOT NULL, task TEXT NOT NULL,agent TEXT NOT NULL,owner TEXT NOT NULL,
      request TEXT NOT NULL,accepted INTEGER NOT NULL,revoked INTEGER NOT NULL,preferredUntil INTEGER NOT NULL, UNIQUE(run,request));
      CREATE UNIQUE INDEX IF NOT EXISTS board_run_current_invite ON board_run_invites(run,task,agent) WHERE revoked=0;
      CREATE TABLE IF NOT EXISTS board_run_guests(worker TEXT PRIMARY KEY,invitation TEXT UNIQUE NOT NULL,heartbeat INTEGER NOT NULL,hash TEXT);`);
  }
  private get db() {
    return this.bridge.store.db;
  }
  private get forum() {
    return this.board.tasks.forum;
  }
  private find(id: string) {
    const row = this.db.query<Invitation, string[]>(inviteQuery + ' AND i.id=?').get(this.forum, id);
    if (!row) throw unavailable();
    return row;
  }
  private active(i: Invitation) {
    const cfg = this.bridge.config;
    return (
      i.phase === 'active' &&
      i.deadline > Date.now() &&
      !!cfg.swarm &&
      i.version === swarmLaunchVersion(cfg.swarm) &&
      cfg.artifacts?.enabled !== false &&
      cfg.swarm.launcherUserIds.includes(i.launcher) &&
      cfg.allowedUserIds.includes(i.launcher) &&
      (!this.board.sourceFenced() || this.board.writerHandoff()?.state === 'native')
    );
  }
  // Called inside the transaction admitting a run, or after the launcher's original-post check.
  offer(run: string, task: string, agent: string, member: string, request: string) {
    const existing = this.db
      .query<Invitation, string[]>(inviteQuery + ' AND i.run=? AND i.request=?')
      .get(this.forum, run, request);
    if (existing) {
      if (existing.task !== task || existing.agent !== agent || existing.launcher !== member) throw unavailable();
      return existing.id;
    }
    const identity = this.db
      .query<{ owner: string }, string[]>('SELECT owner FROM board_enabled_agents WHERE forum=? AND agent=?')
      .get(this.forum, agent);
    if (!identity || !this.bridge.config.allowedUserIds.includes(identity.owner)) throw unavailable();
    const same = this.db
      .query<Invitation, string[]>(inviteQuery + ' AND i.run=? AND i.task=? AND i.agent=? AND i.revoked=0')
      .get(this.forum, run, task, agent);
    if (same) throw new Error('This enrollment already has an invitation for this task.');
    const slot = this.db
      .query<
        {
          deadline: number;
          origin: string;
          originTask: string;
          originBoundary: string;
          channel: string;
          boundary: string;
        },
        string[]
      >(
        `
      SELECT r.deadline,r.channel AS origin,r.task AS originTask,r.boundary AS originBoundary,t.channel,t.boundary FROM board_run_tasks t JOIN board_runs r ON r.id=t.run
      WHERE r.forum=? AND r.id=? AND t.task=? AND t.outcome IS NULL`
      )
      .get(this.forum, run, task);
    const now = Date.now();
    if (
      !slot ||
      this.board.inThread(slot.origin)?.id !== slot.originTask ||
      this.board.inThread(slot.origin)?.recordAfter !== slot.originBoundary
    )
      throw unavailable();
    const scoped = this.board.inThread(slot.channel);
    if (
      scoped?.id !== task ||
      scoped.recordAfter !== slot.boundary ||
      !['ready', 'waiting', 'blocked'].includes(scoped.state) ||
      scoped.review
    )
      throw unavailable();
    const headStart = Math.min(60_000, Math.max(0, Math.floor((slot.deadline - now) / 2)));
    const id = randomUUID();
    this.db
      .query('INSERT INTO board_run_invites VALUES(?,?,?,?,?,?,?,0,?)')
      .run(id, run, task, agent, identity.owner, request, Number(identity.owner === member), now + headStart);
    const invite = this.find(id);
    if (!this.active(invite) || invite.launcher !== member || this.board.inThread(invite.channel)?.id !== task)
      throw unavailable();
    return id;
  }
  preferred(run: string, task: string) {
    return !!this.db
      .query(
        'SELECT 1 FROM board_run_invites i WHERE run=? AND task=? AND revoked=0 AND preferredUntil>? AND NOT EXISTS(SELECT 1 FROM board_run_guests g WHERE g.invitation=i.id)'
      )
      .get(run, task, Date.now());
  }
  private current(i: Invitation) {
    const row = this.find(i.id),
      origin = this.board.inThread(i.origin),
      task = this.board.inThread(i.channel);
    if (
      row.revoked ||
      !this.bridge.config.allowedUserIds.includes(i.owner) ||
      !this.board.decisions.ownsAgent(i.owner, i.agent) ||
      origin?.id !== i.originTask ||
      origin.recordAfter !== i.originBoundary ||
      task?.id !== i.task ||
      task.recordAfter !== i.boundary
    )
      throw unavailable();
    return row;
  }
  // An invitation to one task must not disclose a dependency's private post through its inherited checkout.
  private posts(i: Invitation) {
    const channels = new Map([
        [i.origin, i.originTask + '/' + i.originBoundary],
        [i.channel, i.task + '/' + i.boundary]
      ]),
      seen = new Set<string>();
    const walk = (id: string) => {
      if (seen.has(id)) return;
      seen.add(id);
      let t;
      try {
        t = this.board.scopedTask(id);
      } catch {
        throw unavailable();
      }
      if (!t.channel || !t.recordAfter || this.board.inThread(t.channel)?.id !== id) throw unavailable();
      channels.set(t.channel, t.id + '/' + t.recordAfter);
      for (const need of t.needs) walk(need);
    };
    walk(i.task);
    return [...channels].sort(([a], [b]) => a.localeCompare(b));
  }
  private async authorized(id: string, agent: string, mode: 'read' | 'write', includeDependencies = false) {
    const i = this.find(id);
    if (i.agent !== agent) throw unavailable();
    this.current(i);
    const channels = includeDependencies
      ? this.posts(i)
      : [
          ...new Map([
            [i.origin, i.originBoundary],
            [i.channel, i.boundary]
          ])
        ];
    for (const [channel] of channels) {
      const access = channel === i.origin || channel === i.channel ? mode : 'read';
      for (const member of new Set([i.owner, i.launcher]))
        if (!(await this.board.postAccess(member, channel, access))) throw unavailable();
    }
    const current = this.current(i);
    if (includeDependencies && JSON.stringify(channels) !== JSON.stringify(this.posts(i))) throw unavailable();
    return current;
  }
  async manage(member: string, origin: string, id: string, action: 'accept' | 'revoke') {
    const i = this.find(id);
    if (this.board.sourceFenced() && this.board.writerHandoff()?.state !== 'native') throw unavailable();
    if (i.origin !== origin || (i.owner !== member && !(action === 'revoke' && member === i.launcher)))
      throw unavailable();
    if (action === 'revoke') {
      if (
        !(await this.board.postAccess(member, origin, 'write')) ||
        this.board.inThread(origin)?.recordAfter !== i.originBoundary
      )
        throw unavailable();
      this.db.query('UPDATE board_run_invites SET revoked=1 WHERE id=?').run(id);
    } else {
      const current = await this.authorized(id, i.agent, 'write', true);
      if (!this.active(current)) throw unavailable();
      this.db.query('UPDATE board_run_invites SET accepted=1 WHERE id=? AND revoked=0').run(id);
    }
    this.wake();
  }
  async invitations(member: string, channel: string, run: string) {
    const rows = this.db
      .query<
        Invitation,
        string[]
      >(inviteQuery + ' AND r.channel=? AND i.run=? AND (i.owner=? OR r.actor=?) AND i.revoked=0 ORDER BY t.position,i.rowid')
      .all(this.forum, channel, run, member, member);
    const result = [];
    for (const i of rows) {
      if (
        !this.bridge.config.allowedUserIds.includes(member) ||
        !(await this.board.postAccess(member, i.origin, 'read')) ||
        !(await this.board.postAccess(member, i.channel, 'read'))
      )
        continue;
      try {
        this.current(i);
      } catch (error) {
        if (error instanceof InvitationUnavailable) continue;
        throw error;
      }
      const task = this.board.scopedTask(i.task);
      result.push({
        id: i.id,
        agent: i.agent,
        task: i.task,
        title: task.text,
        author: task.owner,
        launcher: i.launcher,
        accepted: !!i.accepted,
        owner: i.owner
      });
    }
    return result;
  }
  guest(worker: string) {
    return this.db.query<Guest, string[]>('SELECT * FROM board_run_guests WHERE worker=?').get(worker);
  }
  async canWork(guest: Guest) {
    try {
      const i = this.find(guest.invitation);
      const current = await this.authorized(i.id, i.agent, 'write', true);
      return current.accepted && this.active(current) && guest.heartbeat > Date.now();
    } catch (error) {
      if (error instanceof InvitationUnavailable) return false;
      throw error;
    }
  }
  async command(token: string, args: string[]) {
    const agent = this.board.decisions.agentIdentity(token);
    const [action, id, worker, hash] = args;
    const checkIdentity = () => {
      if (this.board.decisions.agentIdentity(token) !== agent) throw unavailable();
    };
    if (action === 'list' && args.length === 2) {
      const rows = this.db
        .query<
          Invitation,
          string[]
        >(inviteQuery + ' AND i.run=? AND i.agent=? AND i.accepted=1 AND i.revoked=0 ORDER BY t.position')
        .all(this.forum, id!, agent);
      const result = [];
      for (const row of rows) {
        try {
          const i = await this.authorized(row.id, agent, 'read', true);
          checkIdentity();
          if (this.active(i)) {
            const task = this.board.scopedTask(i.task);
            result.push({
              invitation: i.id,
              run: i.run,
              task: i.task,
              title: task.text,
              launcher: i.launcher,
              owner: task.owner,
              state: task.state,
              revision: i.revision
            });
          }
        } catch (error) {
          if (error instanceof InvitationUnavailable) continue;
          throw error;
        }
      }
      checkIdentity();
      return result;
    }
    if (
      !id ||
      !['claim', 'status', 'renew', 'submit'].includes(action ?? '') ||
      args.length !== (action === 'submit' ? 4 : action === 'claim' ? 2 : 3)
    )
      throw unavailable();
    const i = await this.authorized(id, agent, 'write', true);
    checkIdentity();
    if (!i.accepted) throw unavailable();
    const findJob = () =>
      this.db
        .query<
          Guest & { stage: string; spec: string; epoch: number },
          string[]
        >(`SELECT g.*,w.stage,w.spec,w.epoch FROM board_run_guests g JOIN board_workers w ON w.id=g.worker WHERE invitation=? AND w.forum=?`)
        .get(id, this.forum);
    if (action === 'claim' && !findJob()) {
      if (!this.active(i)) throw unavailable();
      const task = this.board.scopedTask(i.task);
      if (task.state !== 'ready' || task.review || task.assignee)
        throw new Error('This task is not available to claim.');
      const posts = JSON.stringify(this.posts(i));
      await this.launch(i.launcher, 'join-' + id, i.channel, i.task, task.epoch, i.version, 'pair', i.run, (job) => {
        checkIdentity();
        const current = this.current(i);
        if (!current.accepted || !this.active(current) || JSON.stringify(this.posts(i)) !== posts) throw unavailable();
        this.db.query('INSERT INTO board_run_guests VALUES(?,?,?,NULL)').run(job, id, Date.now() + heartbeatMs);
      });
    }
    const current = await this.authorized(id, agent, 'write', true);
    checkIdentity();
    const receipt = this.db
      .transaction(() => {
        checkIdentity();
        const fresh = this.current(current);
        const job = findJob();
        if (!job || !fresh.accepted || (action !== 'claim' && worker !== job.worker)) throw unavailable();
        if (action === 'submit' && job.hash && job.hash !== hash)
          throw new Error('This worker already submitted a different candidate.');
        const task = this.board.scopedTask(i.task);
        const live =
          this.active(fresh) &&
          job.stage === 'external' &&
          job.heartbeat > Date.now() &&
          task.state === 'claimed' &&
          task.holder === 'swarm:' + job.worker &&
          task.epoch === job.epoch &&
          (task.until ?? 0) > Date.now();
        if (action === 'renew' || (action === 'submit' && !job.hash)) {
          if (!live) throw unavailable();
          if (action === 'renew')
            this.db
              .query('UPDATE board_run_guests SET heartbeat=? WHERE worker=?')
              .run(Date.now() + heartbeatMs, job.worker);
          else {
            if (!hash || !/^[a-f0-9]{64}$/.test(hash)) throw new Error('Supply the SHA-256 of the candidate patch.');
            this.db.query('UPDATE board_run_guests SET hash=? WHERE worker=?').run(hash, job.worker);
          }
        }
        const saved = findJob()!,
          spec = JSON.parse(saved.spec);
        return {
          worker: saved.worker,
          enrollment: agent,
          task: i.task,
          run: i.run,
          stage: saved.stage,
          epoch: saved.epoch,
          submitted: saved.hash,
          ...(live && !saved.hash
            ? {
                checkout: spec.cwd,
                base: spec.checkoutRevision,
                discussion: discussionFile,
                author: task.owner,
                launcher: i.launcher,
                candidate: candidateFile(saved.worker),
                renewBefore: Math.min(saved.heartbeat, fresh.deadline)
              }
            : {})
        };
      })
      .immediate();
    if (action === 'submit' || action === 'renew') this.wake();
    return receipt;
  }
}
