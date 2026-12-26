import { randomUUID } from 'node:crypto';
import { recordNativeEnrollment } from './board-writer-park.js';
import type { Store } from './store.js';
import type { BoardService } from './board-service.js';
import { unavailable, validKey } from './board-decisions-model.js';

type Rotation = { agent: string; requestId: string; expires: number; applied: number | null; baseDigest: string };

// Agent enrollment and credential rotation for one forum.
export class DecisionCredentials {
  constructor(private readonly store: Store, private readonly board: BoardService) {}
  private get forum() { return this.board.tasks.forum; }
  private get db() { return this.store.db; }
  private retired(digest: string) {
    return this.db.query('SELECT 1 FROM board_retired_credentials WHERE forum=? AND digest=?').get(this.forum, digest);
  }
  private unusable(digest: string) {
    return !!this.retired(digest) ||
      !!this.db.query('SELECT 1 FROM board_agent_rotations WHERE forum=? AND newDigest=? AND applied IS NULL').get(this.forum, digest);
  }
  private suspended(owner: string, name: string) {
    return !!this.db.query(`SELECT 1 FROM board_agent_access s JOIN board_agents a ON a.forum=s.forum AND a.agent=s.agent
      WHERE s.forum=? AND s.suspended=1 AND a.owner=? AND a.name=? COLLATE NOCASE`).get(this.forum, owner, name);
  }
  pair(token: string, owner: string, name: string, existingOnly = false) {
    this.board.memberAccess.assertActor('discord:'+owner);
    if (!/^\d{15,20}$/.test(owner) || !validKey.test(name)) throw new Error('Supply a Discord user ID and an agent name (letters, digits, dot, underscore or hyphen).');
    const digest = this.board.agentAccess.credentialDigest(token);
    return this.db.transaction(() => {
      if (this.unusable(digest)) throw new Error('This credential cannot be used for enrollment.');
      const prior=this.db.query<{agent:string;owner:string;name:string},string[]>('SELECT agent,owner,name FROM board_agents WHERE forum=? AND digest=?').get(this.forum,digest);
      if(prior){
        if (!this.board.agentAccess.canManageKey(prior.agent)) throw unavailable();
        if(prior.owner!==owner || prior.name!==name)throw new Error('That credential already belongs to another enrollment.');
        return prior;
      }
      if (existingOnly) throw new Error('New workers need an owner-approved enrollment invitation.');
      if (this.suspended(owner, name)) throw unavailable();
      const agent=randomUUID();
      recordNativeEnrollment(this.db,this.forum,agent,owner);
      this.db.query('INSERT INTO board_agents VALUES(?,?,?,?,?)').run(this.forum,agent,owner,name,digest);
      return {agent,owner,name};
    }).immediate();
  }
  private pendingRotation(agent: string, digest: string, current: string) {
    const existing = this.db.query<Rotation, [string, string]>(
      'SELECT agent,requestId,expires,applied,baseDigest FROM board_agent_rotations WHERE forum=? AND newDigest=?').get(this.forum, digest);
    if (existing && existing.agent !== agent) throw unavailable();
    if (existing && (existing.applied || (existing.expires > Date.now() && current === existing.baseDigest)))
      {return { agent, request: existing.requestId, applied: Boolean(existing.applied) };}
    return undefined;
  }
  prepareRotation(token: string, agent: string) {
    const digest = this.board.agentAccess.credentialDigest(token);
    return this.db.transaction(() => {
      if (!this.board.agentAccess.canManageKey(agent)) throw unavailable();
      const identity = this.db.query<{ digest: string }, [string, string]>('SELECT digest FROM board_active_enrollments WHERE forum=? AND agent=?').get(this.forum, agent);
      if (!identity || this.retired(digest)) throw unavailable();
      const pending = this.pendingRotation(agent, digest, identity.digest);
      if (pending) return pending;
      if (this.db.query('SELECT 1 FROM board_agents WHERE forum=? AND digest=?').get(this.forum, digest))
        {throw new Error('Prepare a separate private file for the replacement credential.');}
      const request = randomUUID();
      this.db.query(`INSERT INTO board_agent_rotations VALUES (?,?,?,?,?,?,NULL) ON CONFLICT(forum,newDigest)
        DO UPDATE SET requestId=excluded.requestId,baseDigest=excluded.baseDigest,expires=excluded.expires`)
        .run(this.forum, request, agent, identity.digest, digest, Date.now() + 15 * 60_000);
      return { agent, request, applied: false };
    }).immediate();
  }
  rotation(owner: string, request: string, confirm = false) {
    return this.db.transaction(() => {
      const record = this.db.query<{ agent: string; name: string; digest: string; baseDigest: string; newDigest: string; applied: number | null; expires: number }, [string, string, string]>(
        `SELECT a.agent,a.name,a.digest,r.baseDigest,r.newDigest,r.applied,r.expires FROM board_agent_rotations r
        JOIN board_active_enrollments a ON a.forum=r.forum AND a.agent=r.agent WHERE r.forum=? AND r.requestId=? AND a.owner=?`).get(this.forum, request, owner);
      if (!record || !this.board.agentAccess.canManageKey(record.agent)) throw unavailable();
      if (record.applied) return { agent: record.agent, name: record.name, applied: true };
      if (record.expires <= Date.now() || record.baseDigest !== record.digest) throw new Error('This rotation expired or another credential was activated. Prepare a new request.');
      if (confirm) {
        if (!record.digest.startsWith('revoked:')) this.db.query('INSERT INTO board_retired_credentials VALUES (?,?)').run(this.forum, record.digest);
        this.db.query('UPDATE board_agents SET digest=? WHERE forum=? AND agent=?').run(record.newDigest, this.forum, record.agent);
        this.db.query('UPDATE board_agent_rotations SET applied=? WHERE forum=? AND requestId=?').run(Date.now(), this.forum, request);
      }
      return { agent: record.agent, name: record.name, applied: confirm };
    }).immediate();
  }
}
