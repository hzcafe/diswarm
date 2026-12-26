import { matchesFields } from './validation.js';
import { runWorkArguments } from './board-request.js';
import { randomUUID } from 'node:crypto';
import type { LaunchRunWorker } from './swarm-runs.js';
import type { Bridge } from './bridge.js';
import type { BoardService } from './board-service.js';
import { holdsLeaseAtEpoch, type Task } from './board.js';
import { swarmForLauncher, swarmLaunchVersion } from './config.js';
import {
  heartbeatMs, invitationListing, inviteQuery, jobQuery, slotQuery, unavailable, unlessUnavailable, workListing, workReceipt,
  type Guest, type GuestJob, type Invitation, type Offer, type Slot, type WorkCommand,
} from './run-participation-model.js';

type CheckIdentity = () => void;
type WorkAction = Exclude<WorkCommand[0], 'list'>;
interface WorkRequest { action: WorkAction; worker?: string; hash?: string; agent: string; i: Invitation; current: Invitation }
const offerable = new Set(['ready', 'waiting', 'blocked']);

export class RunParticipation {
  constructor(
    private readonly bridge: Bridge,
    private readonly board: BoardService,
    private readonly launch: LaunchRunWorker<'pair'>,
    private readonly wake: () => void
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
    const cfg = this.bridge.config; const swarm = swarmForLauncher(cfg, i.launcher);
    return (
      i.phase === 'active' &&
      i.deadline > Date.now() &&
      !!swarm &&
      i.version === swarmLaunchVersion(swarm) &&
      cfg.artifacts?.enabled !== false &&
      this.board.writerAvailable()
    );
  }
  private openSlot(run: string, task: string): Slot {
    const slot = this.db.query<Slot, string[]>(slotQuery).get(this.forum, run, task);
    if (!slot || !this.board.boundTask(slot.originTask, slot.origin, slot.originBoundary)) throw unavailable();
    const scoped = this.board.boundTask(task, slot.channel, slot.boundary);
    if (!scoped || !offerable.has(scoped.state) || scoped.review) throw unavailable();
    return slot;
  }
  // Called inside the transaction admitting a run, or after the launcher's original-post check.
  offer(invite: Offer) {
    const { run, task, agent, member, request } = invite;
    const existing = this.db
      .query<Invitation, string[]>(inviteQuery + ' AND i.run=? AND i.request=?')
      .get(this.forum, run, request);
    if (existing) {
      if (!matchesFields(existing, { task, agent, launcher: member })) throw unavailable();
      return existing.id;
    }
    const identity = this.board.agentAccess.enabledWorker(agent);
    if (!identity || !this.bridge.config.allowedUserIds.includes(identity.owner)) throw unavailable();
    const same = this.db
      .query<Invitation, string[]>(inviteQuery + ' AND i.run=? AND i.task=? AND i.agent=? AND i.revoked=0')
      .get(this.forum, run, task, agent);
    if (same) throw new Error('This enrollment already has an invitation for this task.');
    const slot = this.openSlot(run, task);
    const now = Date.now();
    const headStart = Math.min(60_000, Math.max(0, Math.floor((slot.deadline - now) / 2)));
    const id = randomUUID();
    this.db
      .query('INSERT INTO board_run_invites VALUES(?,?,?,?,?,?,?,0,?)')
      .run(id, run, task, agent, identity.owner, request, Number(identity.owner === member), now + headStart);
    this.checkOffered(id, member, task);
    return id;
  }
  private checkOffered(id: string, member: string, task: string) {
    const invite = this.find(id);
    if (!this.active(invite) || invite.launcher !== member || this.board.inThread(invite.channel)?.id !== task)
      {throw unavailable();}
  }
  preferred(run: string, task: string) {
    return !!this.db
      .query(
        'SELECT 1 FROM board_run_invites i WHERE run=? AND task=? AND revoked=0 AND preferredUntil>? AND NOT EXISTS(SELECT 1 FROM board_run_guests g WHERE g.invitation=i.id)'
      )
      .get(run, task, Date.now());
  }
  private current(i: Invitation) {
    const row = this.find(i.id);
    if (
      row.revoked ||
      !this.bridge.config.allowedUserIds.includes(i.owner) ||
      !this.board.decisions.ownsAgent(i.owner, i.agent) ||
      !this.board.boundTask(i.originTask, i.origin, i.originBoundary) ||
      !this.board.boundTask(i.task, i.channel, i.boundary)
    )
      {throw unavailable();}
    return row;
  }
  private scoped(id: string) {
    try {
      return this.board.scopedTask(id);
    } catch {
      throw unavailable();
    }
  }
  // The checkout of a joined worker inherits the reviewed patches of the task's dependencies, so the posts of
  // those dependencies belong to the invitation's audience.
  private posts(i: Invitation) {
    const channels = new Map([
      [i.origin, i.originTask + '/' + i.originBoundary],
      [i.channel, i.task + '/' + i.boundary]
    ]);
    const seen = new Set<string>();
    const pending = [i.task];
    for (let id = pending.pop(); id !== undefined; id = pending.pop()) {
      if (seen.has(id)) continue;
      seen.add(id);
      const t = this.scoped(id);
      if (!t.channel || !t.recordAfter || this.board.inThread(t.channel)?.id !== id) throw unavailable();
      channels.set(t.channel, t.id + '/' + t.recordAfter);
      pending.push(...t.needs.toReversed());
    }
    return [...channels].toSorted(([a], [b]) => a.localeCompare(b));
  }
  private channels(i: Invitation, includeDependencies: boolean) {
    if (includeDependencies) return this.posts(i);
    return [...new Map([[i.origin, i.originBoundary], [i.channel, i.boundary]])];
  }
  private async checkAccess(i: Invitation, channels: Array<[string, string]>, mode: 'read' | 'write') {
    for (const [channel] of channels) {
      const access = channel === i.origin || channel === i.channel ? mode : 'read';
      for (const member of new Set([i.owner, i.launcher]))
        {if (!(await this.board.postAccess(member, channel, access))) throw unavailable();}
    }
  }
  private async authorized(id: string, agent: string, mode: 'read' | 'write', includeDependencies = false) {
    const i = this.find(id);
    if (i.agent !== agent) throw unavailable();
    this.current(i);
    const channels = this.channels(i, includeDependencies);
    await this.checkAccess(i, channels, mode);
    const current = this.current(i);
    if (includeDependencies && JSON.stringify(channels) !== JSON.stringify(this.posts(i))) throw unavailable();
    return current;
  }
  async manage(member: string, origin: string, id: string, action: 'accept' | 'revoke') {
    const i = this.find(id);
    if (!this.board.writerAvailable()) throw unavailable();
    if (i.origin !== origin || (i.owner !== member && !(action === 'revoke' && member === i.launcher)))
      {throw unavailable();}
    if (action === 'revoke') await this.revoke(member, i);
    else await this.accept(i);
    this.wake();
  }
  private async revoke(member: string, i: Invitation) {
    if (!(await this.board.postAccess(member, i.origin, 'write')) || this.board.inThread(i.origin)?.recordAfter !== i.originBoundary)
      {throw unavailable();}
    this.db.query('UPDATE board_run_invites SET revoked=1 WHERE id=?').run(i.id);
  }
  private async accept(i: Invitation) {
    const current = await this.authorized(i.id, i.agent, 'write', true);
    if (!this.active(current)) throw unavailable();
    this.db.query('UPDATE board_run_invites SET accepted=1 WHERE id=? AND revoked=0').run(i.id);
  }
  private async readable(member: string, i: Invitation) {
    return this.bridge.config.allowedUserIds.includes(member) &&
      await this.board.postAccess(member, i.origin, 'read') && await this.board.postAccess(member, i.channel, 'read');
  }
  async invitations(member: string, channel: string, run: string) {
    const rows = this.db
      .query<Invitation, string[]>(inviteQuery + ' AND r.channel=? AND i.run=? AND (i.owner=? OR r.actor=?) AND i.revoked=0 ORDER BY t.position,i.rowid')
      .all(this.forum, channel, run, member, member);
    const result = [];
    for (const i of rows) {
      if (!(await this.readable(member, i))) continue;
      if (!(await unlessUnavailable(() => this.current(i)))) continue;
      result.push(invitationListing(i, this.board.scopedTask(i.task)));
    }
    return result;
  }
  guest(worker: string) {
    return this.db.query<Guest, string[]>('SELECT * FROM board_run_guests WHERE worker=?').get(worker);
  }
  async canWork(guest: Guest) {
    const working = await unlessUnavailable(async () => {
      const i = this.find(guest.invitation);
      const current = await this.authorized(i.id, i.agent, 'write', true);
      return current.accepted && this.active(current) && guest.heartbeat > Date.now();
    });
    return working ?? false;
  }
  async command(token: string, args: string[]) {
    const agent = this.board.decisions.agentIdentity(token);
    const command = runWorkArguments(args);
    if (!command) throw unavailable();
    const checkIdentity = () => {
      if (this.board.decisions.agentIdentity(token) !== agent) throw unavailable();
    };
    if (command[0] === 'list') return this.listWork(command[1], agent, checkIdentity);
    return this.work(command, agent, checkIdentity);
  }
  private async listWork(run: string, agent: string, checkIdentity: CheckIdentity) {
    const rows = this.db
      .query<Invitation, string[]>(inviteQuery + ' AND i.run=? AND i.agent=? AND i.accepted=1 AND i.revoked=0 ORDER BY t.position')
      .all(this.forum, run, agent);
    const result = [];
    for (const row of rows) {
      const listed = await unlessUnavailable(async () => {
        const i = await this.authorized(row.id, agent, 'read', true);
        checkIdentity();
        return this.active(i) ? workListing(i, this.board.scopedTask(i.task)) : undefined;
      });
      if (listed) result.push(listed);
    }
    checkIdentity();
    return result;
  }
  private job(invitation: string) {
    return this.db.query<GuestJob, string[]>(jobQuery).get(invitation, this.forum);
  }
  private async work(command: Exclude<WorkCommand, ['list', ...unknown[]]>, agent: string, checkIdentity: CheckIdentity) {
    const [action, id, worker, hash] = command;
    const i = await this.authorized(id, agent, 'write', true);
    checkIdentity();
    if (!i.accepted) throw unavailable();
    if (action === 'claim' && !this.job(id)) await this.claim(i, checkIdentity);
    const current = await this.authorized(id, agent, 'write', true);
    checkIdentity();
    const request: WorkRequest = { action, worker, hash, agent, i, current };
    const receipt = this.db.transaction(() => this.workReceipt(request, checkIdentity)).immediate();
    if (action === 'submit' || action === 'renew') this.wake();
    return receipt;
  }
  private async claim(i: Invitation, checkIdentity: CheckIdentity) {
    if (!this.active(i)) throw unavailable();
    const task = this.board.scopedTask(i.task);
    if (task.state !== 'ready' || task.review || task.assignee)
      {throw new Error('This task is not available to claim.');}
    const posts = JSON.stringify(this.posts(i));
    await this.launch({ actor: i.launcher, request: 'join-' + i.id, channel: i.channel, task: i.task, epoch: task.epoch, version: i.version, mode: 'pair', run: i.run, attach: (job) => {
      checkIdentity();
      const current = this.current(i);
      if (!current.accepted || !this.active(current) || JSON.stringify(this.posts(i)) !== posts) throw unavailable();
      this.db.query('INSERT INTO board_run_guests VALUES(?,?,?,NULL)').run(job, i.id, Date.now() + heartbeatMs);
    } });
  }
  private claimedJob(request: WorkRequest, fresh: Invitation): GuestJob {
    const { action, worker, hash } = request;
    const job = this.job(request.i.id);
    if (!job || !fresh.accepted || (action !== 'claim' && worker !== job.worker)) throw unavailable();
    if (action === 'submit' && job.hash && job.hash !== hash)
      {throw new Error('This worker already submitted a different candidate.');}
    return job;
  }
  private live(fresh: Invitation, job: GuestJob, task: Task) {
    return this.active(fresh) && job.stage === 'external' && job.heartbeat > Date.now() &&
      holdsLeaseAtEpoch(task, 'swarm:' + job.worker, job.epoch);
  }
  private recordWork(action: WorkAction, worker: string, hash: string | undefined) {
    if (action === 'renew') {
      this.db.query('UPDATE board_run_guests SET heartbeat=? WHERE worker=?').run(Date.now() + heartbeatMs, worker);
      return;
    }
    if (hash === undefined || !/^[a-f0-9]{64}$/.test(hash)) throw new Error('Supply the SHA-256 of the candidate patch.');
    this.db.query('UPDATE board_run_guests SET hash=? WHERE worker=?').run(hash, worker);
  }
  private workReceipt(request: WorkRequest, checkIdentity: CheckIdentity) {
    const { action, agent, i } = request;
    checkIdentity();
    const fresh = this.current(request.current);
    const job = this.claimedJob(request, fresh);
    const task = this.board.scopedTask(i.task);
    const live = this.live(fresh, job, task);
    if (action === 'renew' || (action === 'submit' && !job.hash)) {
      if (!live) throw unavailable();
      this.recordWork(action, job.worker, request.hash);
    }
    const saved = this.job(i.id);
    if (!saved) throw unavailable();
    return workReceipt({ saved, agent, i, fresh, task, live });
  }
}
