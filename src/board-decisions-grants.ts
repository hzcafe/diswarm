import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import { DecisionActions } from './board-decisions-actions.js';
import { activeGrants, stale, unavailable } from './board-decisions-model.js';

// Links from an owner's agents to task posts, and the owner's Inbox delegation on each link.
export class DecisionGrants extends DecisionActions {
  async link(owner: string, agent: string, channel: string, request: string) {
    const before = this.board.tasks.inThread(channel);
    const boundary = before?.recordAfter;
    if (!before || !boundary || !await this.permitted(owner, channel, 'write')) throw unavailable();
    return this.store.db.transaction(() => {
      const task = this.board.tasks.inThread(channel);
      if (!this.ownsAgent(owner, agent) || task?.id !== before.id || task.recordAfter !== boundary) throw unavailable();
      const input = JSON.stringify(['link', agent, channel, task.recordAfter]);
      const prior = this.receipt(owner, request, input, z.looseObject({ grantId: z.string() }));
      if (prior) {
        const current = this.grant(agent, task.id);
        if (current.grantId !== prior.grantId) throw unavailable();
        return current;
      }
      this.store.db.query(`INSERT INTO board_agent_grants VALUES (?,?,?,?,?,?,?,NULL)
        ON CONFLICT(forum,agent,task,boundary) WHERE revoked IS NULL DO NOTHING`).run(randomUUID(), this.forum, agent, task.id, channel, boundary, Date.now());
      const grant = this.grant(agent, task.id);
      this.record(owner, request, input, { grantId: grant.grantId });
      return grant;
    }).immediate();
  }
  private delegateTarget(owner: string, channel: string, grantId: string) {
    const target = this.store.db
      .query<{ agent: string; accessVersion: number }, string[]>(
        `SELECT g.agent,a.accessVersion FROM ${activeGrants} g JOIN board_enabled_agents a USING(forum,agent)
       WHERE g.forum=? AND a.owner=? AND g.channel=? AND g.grantId=? AND g.revoked IS NULL`
      )
      .get(this.forum, owner, channel, grantId);
    if (!target || this.board.transferred()) throw unavailable();
    return target;
  }
  delegateControl(owner: string, channel: string, grant: string) {
    const { accessVersion } = this.delegateTarget(owner, channel, grant);
    const { enabled, version } = this.delegation(grant);
    const token = this.board.browser.save('discord:' + owner, channel, {
      kind: 'inboxDelegate',
      grant,
      enabled: !enabled,
      version,
      accessVersion
    });
    return { enabled: !!enabled, token };
  }
  async confirmDelegation(owner: string, channel: string, token: string) {
    const actor = 'discord:' + owner;
    const panel = this.board.browser.load(actor, channel, token);
    if (panel.kind !== 'inboxDelegate' || !(await this.permitted(owner, channel, 'write'))) throw unavailable();
    return this.store.db
      .transaction(() => {
        this.board.browser.load(actor, channel, token);
        if (this.delegateTarget(owner, channel, panel.grant).accessVersion !== panel.accessVersion) throw unavailable();
        const current = this.delegation(panel.grant);
        const input = JSON.stringify(['delegate', panel.grant, panel.version, panel.enabled]);
        if (this.receipt(owner, token, input, z.unknown())) return !!current.enabled;
        if (current.version !== panel.version) throw stale();
        this.store.db
          .query(
            `INSERT INTO board_inbox_delegation VALUES(?,?,?) ON CONFLICT(grantId)
        DO UPDATE SET enabled=excluded.enabled,version=excluded.version`
          )
          .run(panel.grant, Number(panel.enabled), current.version + 1);
        this.record(owner, token, input, true);
        return panel.enabled;
      })
      .immediate();
  }
  revoke(owner: string, grantId: string) {
    const result = this.store.db.query(`UPDATE board_agent_grants SET revoked=COALESCE(revoked,?)
      WHERE forum=? AND grantId=? AND agent IN (SELECT agent FROM board_agents WHERE forum=? AND owner=?)`)
      .run(Date.now(), this.forum, grantId, this.forum, owner);
    if (!result.changes) throw unavailable();
  }
  async grants(owner: string, after = 0) {
    const grants = this.store.db.query<{ cursor: number; grantId: string; agent: string; name: string; channel: string }, [string, string, number]>(`SELECT g.rowid AS cursor,g.grantId,a.agent,a.name,g.channel
      FROM board_agent_grants g JOIN board_agents a ON a.forum=g.forum AND a.agent=g.agent
      WHERE g.forum=? AND a.owner=? AND g.revoked IS NULL AND g.rowid>? ORDER BY g.rowid LIMIT 11`).all(this.forum, owner, after);
    return Promise.all(grants.map(async grant => ({
      ...grant,
      delegatesInbox: !!this.delegation(grant.grantId).enabled,
      channel: await this.permitted(owner, grant.channel, 'read') ? grant.channel : null
    })));
  }
}
