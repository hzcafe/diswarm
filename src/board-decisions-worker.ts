import { pageOf } from './pagination.js';
import type { DecisionReference } from './decision-evidence.js';
import { DecisionRecords } from './board-decisions-records.js';
import {
  DecisionUnavailable, decisionItems, inboxPageSize, sortWorkerMatches, unavailable, workerMatches,
  type InboxLocation, type WorkerFilter
} from './board-decisions-model.js';

export interface WorkerPageQuery {
  filter: WorkerFilter;
  query: string;
  page: number;
  sort: InboxLocation['sort'];
  direction: InboxLocation['direction'];
}
type Permission = Promise<boolean | { name: string }>;
type WorkerItem = Awaited<ReturnType<DecisionWorkerViews['workerItem']>>;

// The Inbox as a linked worker sees it: its own questions and those its owner delegated on a shared post.
export class DecisionWorkerViews extends DecisionRecords {
  // A link is scoped to one post incarnation. Sharing the owner's Discord identity grants no sibling access.
  private workerScope(token: string, id: number) {
    if (this.board.transferred()) throw unavailable();
    const reader = this.agentEnrollment(token);
    const row = this.row(reader.owner, id);
    const own = reader.agent === row.agent;
    const tasks = new Set([row.task]);
    const refs: DecisionReference[] = JSON.parse(row.sources);
    for (const ref of refs) if (typeof ref !== 'number') tasks.add(ref.task);
    const grants = [...tasks].map((task) => {
      const source = this.grant(row.agent, task);
      const linked = this.grant(reader.agent, task);
      if (source.channel !== linked.channel || source.boundary !== linked.boundary) throw unavailable();
      return { task, channel: source.channel, source: source.grantId, reader: linked.grantId };
    });
    const [first] = grants;
    if (!first) throw unavailable();
    const delegation = this.delegation(first.reader);
    if (!own && !delegation.enabled) throw unavailable();
    const generations = this.store.db
      .query<
        { agent: string; accessVersion: number },
        string[]
      >('SELECT agent,accessVersion FROM board_enabled_agents WHERE forum=? AND agent IN (?,?) ORDER BY agent')
      .all(this.forum, reader.agent, row.agent);
    const fingerprint = JSON.stringify([
      reader.agent,
      row.grantId,
      row.sources,
      row.anchor,
      grants,
      generations,
      own ? null : delegation.version
    ]);
    return { row, grants, fingerprint };
  }

  protected async workerItem(token: string, id: number, reads = new Map<string, Permission>()) {
    const before = this.workerScope(token, id);
    let channelName = before.row.channel;
    for (const g of before.grants) {
      const message = g.task === before.row.task ? (before.row.anchor ?? undefined) : undefined;
      const key = JSON.stringify([g.channel, message]);
      let permission = reads.get(key);
      if (!permission) {
        permission = this.permitted(before.row.owner, g.channel, 'read', message);
        reads.set(key, permission);
      }
      const allowed = await permission;
      if (!allowed) throw unavailable();
      if (g.task === before.row.task && allowed !== true) channelName = allowed.name;
    }
    // The caller runs this again inside its final SQLite read or write, after any further asynchronous checks.
    return () => {
      const live = this.workerScope(token, id);
      if (live.fingerprint !== before.fingerprint) throw unavailable();
      const item = this.view(live.row, false, true);
      if (item.sources.some((s) => 'removed' in s)) throw unavailable();
      if (item.answer) {
        const current = this.evidence(live.row, item.answer.entry);
        item.answer = current ? { ...item.answer, text: current.text } : null;
      }
      return { ...item, channelName };
    };
  }

  private async workerCandidates(token: string, owner: string, agent: string) {
    const ids = this.store.db
      .query<{ id: number }, string[]>(
        `SELECT d.id ${decisionItems} WHERE g.forum=? AND a.owner=?
        AND g.revoked IS NULL AND (g.agent=? OR EXISTS(SELECT 1 FROM board_agent_grants h
        JOIN board_inbox_delegation p ON p.grantId=h.grantId AND p.enabled=1 WHERE h.forum=g.forum
        AND h.agent=? AND h.task=g.task AND h.channel=g.channel AND h.boundary=g.boundary AND h.revoked IS NULL))
        ORDER BY COALESCE(d.rank,d.id),d.id`
      )
      .all(this.forum, owner, agent, agent);
    const reads = new Map<string, Permission>();
    const visible: WorkerItem[] = [];
    for (const { id } of ids) {
      try {
        visible.push(await this.workerItem(token, id, reads));
      } catch (e) {
        if (!(e instanceof DecisionUnavailable)) throw e;
      }
    }
    return visible;
  }

  protected async workerPage(token: string, { filter, query, page, sort, direction }: WorkerPageQuery) {
    const reader = this.board.agentAccess.enrollment(token, 'worker');
    if (!reader || this.board.transferred()) throw unavailable();
    const { owner, agent } = reader;
    const orderVersion = this.orderVersion(owner);
    const visible = await this.workerCandidates(token, owner, agent);
    return this.store.db.transaction(() => {
      if (this.board.agentAccess.enrollment(token, 'worker')?.accessVersion !== reader.accessVersion || this.board.transferred())
        {throw unavailable();}
      if (this.orderVersion(owner) !== orderVersion) throw new Error('The Inbox order changed. Reload this page.');
      const matches = sortWorkerMatches(listedItems(visible, filter, query), sort, direction);
      const { pages, index, items } = pageOf(matches, inboxPageSize, page);
      return { items, count: matches.length, sort, direction, page: index, pages, orderVersion };
    })();
  }
}

function listedItems(visible: WorkerItem[], filter: WorkerFilter, query: string) {
  const matches = [];
  for (const item of visible) {
    try {
      const v = item();
      if (!workerMatches(v, filter, query)) continue;
      matches.push({
        id: v.id,
        title: v.title,
        version: v.version,
        state: v.state,
        seen: v.seen,
        agent: v.agentId,
        agentName: v.agent,
        channelName: v.channelName
      });
    } catch (e) {
      if (!(e instanceof DecisionUnavailable)) throw e;
    }
  }
  return matches;
}
