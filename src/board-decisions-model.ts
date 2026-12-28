import { z } from 'zod';
import { commandRoute } from './validation.js';
import type { DecisionBlock } from './decision-evidence.js';

export type Access = 'read' | 'write';
export interface Grant { grantId: string; owner: string; agent: string; name: string; task: string; channel: string; boundary: string }
export const answerReceipt = z.looseObject({ text: z.string(), entry: z.number(), destination: z.literal('chat').optional() });
export type Answer = z.output<typeof answerReceipt>;
export const inboxFilters = ['open', 'unread', 'archived'] as const;
export const inboxSorts = ['manual', 'latest', 'channel', 'agent'] as const;
const sortOrder = z.enum(inboxSorts); const sortDirection = z.enum(['asc', 'desc']); const pageIndex = z.int().nonnegative();
export const inboxLocation = z.object({ filter: z.enum(inboxFilters), sort: sortOrder, direction: sortDirection, page: pageIndex, afterId: pageIndex.optional() });
export type InboxLocation = z.output<typeof inboxLocation>;
export const defaultInbox: InboxLocation = { filter: 'open', sort: 'manual', direction: 'asc', page: 0 };
export const workerFilter = inboxLocation.shape.filter.or(z.literal('all'));
export type WorkerFilter = z.infer<typeof workerFilter>;
const pageOptions = [z.string().optional(), sortOrder.default('manual'), sortDirection.default('asc')] as const;
export const inboxPages = {
  list: z.tuple([workerFilter.default('open').transform(filter => ({ filter, query: '' })), ...pageOptions]),
  search: z.tuple([z.string().trim().toLowerCase().min(1).max(200).transform(query => ({ filter: 'all' as const, query })), ...pageOptions])
};
const decimal = z.string().regex(/^\d+$/).transform(Number);
export const itemId = decimal.pipe(z.int().positive()); export const offset = decimal.pipe(pageIndex);
export const numberError = 'Use a valid Inbox item, page or version number.';
export const itemUsage = 'Workers can list, search, get, move, close, restore or download evidence from authorized Inbox questions. Only the owner can answer or mark them read.';
export const itemRoute = commandRoute<{ token: string; owner: string; id: number; request: string }>(itemUsage);
export const textArg = z.string(); export const triple = z.tuple([textArg, textArg, textArg]);
export const inboxPageSize = 10;
export class DecisionUnavailable extends Error { }
export class StaleDecision extends Error { }
export type DecisionState = 'open' | 'answered' | 'dismissed' | 'done';
export const decisionStates = z.enum(['open', 'answered', 'dismissed', 'done']);
export interface DecisionRow extends Grant {
  description: string; blocks: string; id: number; title: string; anchor: string | null; choices: string; multiple: number; sources: string; version: number; seen: number; state: DecisionState; answer: string | null;
}
export const unavailable = () => new DecisionUnavailable('This item or its destination is unavailable.');
export const stale = () => new StaleDecision('This item changed. Reopen it to use its current choices.');
export const validKey = /^[a-zA-Z0-9._-]{1,80}$/;
// Chat grants are derived from the owner's current consent. board_agent_grants, the only table an older
// forum-only reader consults, holds no row for these IDs.
export const chatGrants=`SELECT c.forum,c.agent,'chat' AS task,'dm:'||c.agent AS channel,CAST(c.generation AS TEXT) AS boundary,
  'chat/'||c.forum||'/'||c.agent||'/'||c.generation AS grantId,NULL AS revoked FROM board_chats c
  JOIN board_agents identity ON identity.forum=c.forum AND identity.agent=c.agent AND identity.owner=c.owner
  WHERE c.enabled=1`;
export const activeGrants = `(
  SELECT g.forum,g.agent,g.task,g.channel,g.boundary,g.grantId,g.revoked FROM board_agent_grants g
  JOIN board_tasks t ON t.forum=g.forum AND t.id=g.task AND json_extract(t.view,'$.channel')=g.channel
  AND json_extract(t.view,'$.recordAfter')=g.boundary UNION ALL ${chatGrants}
)`;
export const joined = `FROM ${activeGrants} g JOIN board_enabled_agents a ON a.forum=g.forum AND a.agent=g.agent`;
export const fields = 'g.grantId,a.owner,a.agent,a.name,g.task,g.channel,g.boundary';
export const decisionItems = joined + ` JOIN board_decisions d ON d.grantId=g.grantId AND NOT EXISTS (
  SELECT 1 FROM board_decision_audiences s WHERE s.item=d.id AND NOT EXISTS (
    SELECT 1 FROM ${activeGrants} live WHERE live.grantId=s.grantId AND live.revoked IS NULL))`;

export const decisionSchema = `CREATE TABLE IF NOT EXISTS board_agents(
      forum TEXT NOT NULL, agent TEXT NOT NULL, owner TEXT NOT NULL, name TEXT NOT NULL, digest TEXT NOT NULL,
      PRIMARY KEY(forum,agent), UNIQUE(forum,digest));
      CREATE TABLE IF NOT EXISTS board_agent_rotations(
      forum TEXT NOT NULL, requestId TEXT NOT NULL, agent TEXT NOT NULL, baseDigest TEXT NOT NULL,
      newDigest TEXT NOT NULL, expires INTEGER NOT NULL, applied INTEGER, PRIMARY KEY(forum,requestId), UNIQUE(forum,newDigest));
      CREATE TABLE IF NOT EXISTS board_retired_credentials(forum TEXT NOT NULL,digest TEXT NOT NULL,PRIMARY KEY(forum,digest));
      CREATE TRIGGER IF NOT EXISTS retire_pending_agent_key AFTER DELETE ON board_agent_rotations
      WHEN OLD.applied IS NULL BEGIN
        INSERT OR IGNORE INTO board_retired_credentials(forum,digest) VALUES(OLD.forum,OLD.newDigest);
      END;
      CREATE TABLE IF NOT EXISTS board_agent_grants(
      grantId TEXT PRIMARY KEY, forum TEXT NOT NULL, agent TEXT NOT NULL, task TEXT NOT NULL, channel TEXT NOT NULL,
      boundary TEXT NOT NULL, granted INTEGER NOT NULL, revoked INTEGER);
      CREATE UNIQUE INDEX IF NOT EXISTS board_agent_active ON board_agent_grants(forum,agent,task,boundary) WHERE revoked IS NULL;
      CREATE TABLE IF NOT EXISTS board_decisions(
      id INTEGER PRIMARY KEY, grantId TEXT NOT NULL, itemKey TEXT NOT NULL, title TEXT NOT NULL, choices TEXT NOT NULL,
      sources TEXT NOT NULL, anchor TEXT, version INTEGER NOT NULL DEFAULT 1, seen INTEGER NOT NULL DEFAULT 0,
      state TEXT NOT NULL DEFAULT 'open', answer TEXT, UNIQUE(grantId,itemKey));
      CREATE INDEX IF NOT EXISTS board_decision_list ON board_decisions(grantId,state,id);
      CREATE TABLE IF NOT EXISTS board_decision_audiences(
      item INTEGER NOT NULL,grantId TEXT NOT NULL,channel TEXT NOT NULL,PRIMARY KEY(item,grantId));
      CREATE TABLE IF NOT EXISTS board_inbox_delegation(
      grantId TEXT PRIMARY KEY, enabled INTEGER NOT NULL, version INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS board_decision_receipts(
      forum TEXT NOT NULL, owner TEXT NOT NULL, request TEXT NOT NULL, input TEXT NOT NULL, result TEXT NOT NULL,
      PRIMARY KEY(forum,owner,request));
      CREATE TABLE IF NOT EXISTS board_decision_drafts(
      id INTEGER PRIMARY KEY, owner TEXT NOT NULL, note TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS board_inbox_views(
      forum TEXT NOT NULL, owner TEXT NOT NULL, orderVersion INTEGER NOT NULL DEFAULT 0,
      location TEXT, selected INTEGER, PRIMARY KEY(forum,owner));`;
export const decisionColumns = {
  description: "TEXT NOT NULL DEFAULT ''", blocks: "TEXT NOT NULL DEFAULT '[]'", rank: 'INTEGER', multiple: 'INTEGER NOT NULL DEFAULT 0',
} as const;

export interface ProposalBody { title: string; choices: string[]; sources: number[]; version?: number; replyTo?: number; multiple?: boolean; details?: unknown }

export function validQuestion(title: string, choices: string[]) {
  if (!title.trim() || title.length > 360 || choices.length > 20) return false;
  return !choices.some(s => !s.trim() || s.length > 100) && new Set(choices).size === choices.length;
}

export function proposalChanged(row: DecisionRow, next: Pick<DecisionRow, 'description' | 'blocks' | 'title' | 'choices' | 'sources' | 'anchor'> & { multiple: boolean }) {
  return row.description !== next.description || row.blocks !== next.blocks || row.title !== next.title ||
    row.choices !== next.choices || row.sources !== next.sources || row.anchor !== next.anchor || Boolean(row.multiple) !== next.multiple;
}

interface WorkerView {
  title: string; description: string; choices: string[]; state: DecisionState; seen: boolean;
  blocks: DecisionBlock[]; sources: Array<{ text?: unknown } | object>;
}

function inFilter(v: WorkerView, filter: WorkerFilter) {
  if (filter === 'open') return v.state === 'open';
  if (filter === 'unread') return !v.seen && v.state === 'open';
  if (filter === 'archived') return v.state !== 'open';
  return true;
}

function searchable(v: WorkerView) {
  return [
    v.title,
    v.description,
    ...v.choices,
    ...v.blocks.flatMap((b) => (b.type === 'text' ? [b.text] : [])),
    ...v.sources.flatMap((s) => ('text' in s && typeof s.text === 'string' ? [s.text] : []))
  ];
}

export function workerMatches(v: WorkerView, filter: WorkerFilter, query: string) {
  if (!inFilter(v, filter)) return false;
  return !query || searchable(v).some((s) => s.toLowerCase().includes(query));
}

export function sortWorkerMatches<T extends { id: number; agentName: string; channelName: string }>(
  matches: T[], sort: InboxLocation['sort'], direction: InboxLocation['direction']
) {
  let sorted = matches;
  if (sort === 'latest') sorted = matches.toSorted((a, b) => a.id - b.id);
  if (sort === 'agent' || sort === 'channel') {
    const key = sort === 'agent' ? 'agentName' : 'channelName';
    sorted = matches.toSorted((a, b) => {
      const left = a[key].normalize('NFKC').toLowerCase();
      const right = b[key].normalize('NFKC').toLowerCase();
      if (left === right) return 0;
      return left < right ? -1 : 1;
    });
  }
  return direction === 'desc' ? sorted.toReversed() : sorted;
}
