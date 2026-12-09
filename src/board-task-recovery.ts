import { z } from 'zod';
import { hasTable } from './sqlite-columns.js';
import { sha256Hex, sha256Json } from './digest.js';
import { registryPath } from './install.js';
import { recoverAuthorCorrection } from './board-author-correction.js';
import { verifiedReview,hasNativeWorkers, workerLauncher } from './board-supervised-claims.js';
import { recoverManagedReply, nativeReplyTip } from './board-managed-replies.js';
import {
  checkRemoval,
  removalFact,
  removalProgress,
  verifyRemovalEvent,
  type DiscordRemoval,
  type RemovalReceipt
} from './board-managed-discord-removal.js';
import {recoveredDiscordEdit} from './board-managed-discord-edit.js';
import { deterministicTask, assignmentIdentity, sourceLeaseEpoch } from './board-task-stage.js';
import { auxiliaryVerifier } from './board-lease-clock.js';
import { acceptedReplyEntry, historyPartition, indexedThrough, promoteHistory, retiredClaimProof } from './board-managed-history.js';
import { matchesStage, writerHandoff, releaseWriter } from './board-writer-park.js';
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { BoardEventView, EventsPage, MessageView } from '@vercel/board';
import { canonicalBoardActor, openBoardAuthority, type BoardAuthority } from './board-authority.js';
import { copyBoardDatabase, copyRegular, outputDirectory, present, publishDirectory } from './board-backup.js';
import {
  createRecoveryFileTables,
  linkRecoveredFiles,
  matchesRecoveredIncoming,
  recoverUploads,
  uploadIds,
  recordRecoveredCopy,
  reviseRecoveredCopy,
  unlinkRecoveredFiles
} from './board-recovered-files.js';
import type { Discussion } from './board-task-discussion.js';
import { planLabels } from './board-labels.js';
import { readPublicationExport, type PublishedCopy } from './board-publication.js';
import { publicationEditSteps, recoverPublishedEdit, recoverPublishedReply } from './board-publication-recovery.js';
import { reactionName } from './board-emoji.js';
import {
  nativeActor,
  nativeCheckpoint,
  taskLog as log,
  taskJournal,
  type NativeRow,
  sourceState,
  buildStageReport, matchesTaskContent, readTaskListing,
  type Mapping, type StageReport,
  type Source
} from './board-task-stage.js';
import { TaskBoard, assignmentFact, taskEnded, type BoardEventRow, type BoardFact, type Task } from './board.js';
import { Store } from './store.js';

async function fileDigest(path: string) {
  const sum = createHash('sha256');
  for await (const chunk of createReadStream(path)) sum.update(chunk);
  return sum.digest('hex');
}
const incompatible = (detail: string) =>
  new Error('Cannot reverse this task Board: ' + detail + '. Keep the native writer and its data.');

function inspectLog(baseline: Database, changed: Database, verifyClock?: (db:Database)=>void) {
  // The public tail intentionally omits grants, queue records and events in other channels. The
  // pinned local backend journal lets recovery detect such writes before publishing a candidate.
  for (const db of [baseline, changed]) {
    if (db.query<{ quick_check: string }, []>('PRAGMA quick_check').get()?.quick_check !== 'ok')
      throw incompatible('native database integrity check failed');
    if (db===changed && verifyClock) verifyClock(db);
    else if (db.query('SELECT 1 FROM a2_events WHERE session_id<>? LIMIT 1').get(log))
      throw incompatible('there are records outside the task journal');
  }
  using after = taskJournal(changed);
  const digest = createHash('sha256');
  let boundary = 0;
  for (const row of taskJournal(baseline)) {
    if (!isDeepStrictEqual(after.next().value, row))
      throw incompatible('native history diverges from the parked stage');
    digest.update(JSON.stringify(row) + '\n');
    boundary = row.idx;
  }
  const nativeOrigin = digest.copy().digest('hex');
  let head = boundary;
  for (const row of after) {
    if (row.idx !== head + 1) throw incompatible('native event positions have a gap');
    digest.update(JSON.stringify(row) + '\n');
    head = row.idx;
  }
  return { boundary, nativeOrigin, head, digest: digest.digest('hex') };
}
function actorDecoder(source: Source, store: Store, ticket?: string) {
  const known = new Set(
    store.db
      .query<{ actor: string }, [string]>('SELECT DISTINCT actor FROM board_events WHERE forum=?')
      .all(source.forum)
      .map((r) => r.actor)
  );
  for (const [agent, owner] of source.agents) {
    known.add(agent);
    known.add(owner);
  }
  for (const task of source.tasks.values()) {
    if (task.assignee) known.add(task.assignee);
    if (task.holder) known.add(task.holder);
  }
  const profiles = new Map<string, string>();
  const registerProfile = (actor: string, owner: string) => {
    const who = assignmentIdentity(actor, owner, source.agents.get(actor));
    if (who.profile) profiles.set(nativeActor(who), actor);
  };
  const owners = new Set(Array.from(source.tasks.values(), (t) => t.owner));
  for (const actor of known) {
    const owner = source.agents.get(actor);
    const candidates = owner ? [owner] : actor.startsWith('local:') ? owners : [];
    for (const taskOwner of candidates) registerProfile(actor, taskOwner);
  }
  if (ticket && hasNativeWorkers(store.db)) {
    for(const {id} of store.db.query<{id:string},[string,string]>("SELECT id FROM board_workers WHERE forum=? AND ticket=? AND stage='ended' AND json_extract(spec,'$.id')=id").iterate(source.forum, ticket)) known.add('swarm:'+id);
  }
  if (ticket && hasTable(store.db, 'board_managed_requests')) {
    for(const {owner,assignee} of store.db.query<{owner:string;assignee:string},[string,string]>(
      "SELECT actor AS owner,json_extract(response,'$.assignee') AS assignee FROM board_managed_requests WHERE forum=? AND ticket=? AND event IS NOT NULL AND json_extract(command,'$.action') IN ('create','assign') AND json_extract(response,'$.assignee') IS NOT NULL"
    ).iterate(source.forum, ticket)) registerProfile(assignee, owner);
  }
  return (id: string) => {
    if (profiles.has(id)) return profiles.get(id)!;
    const actor = canonicalBoardActor(id);
    if (actor !== undefined && (known.has(actor) || /^(?:discord:\d{1,20}|local:\d{1,20}\+[\w.-]{1,80})$/.test(actor))) return actor;
    throw incompatible('an actor has no verified Diswarm identity mapping');
  };
}

async function readNative<T>(authority: BoardAuthority, actor: string, path: string) {
  const r = await authority.request(actor, path);
  if (!r.ok) throw incompatible('could not read ' + path.split('?')[0] + ' (' + r.status + ')');
  return (await r.json()) as T;
}

export interface ReplyReplay {
  store: Store;
  board: TaskBoard;
  origin: string;
  actor: string;
  task: Task;
  row: NativeRow;
  message: MessageView;
  add: (fact: BoardFact) => number;
}

type AssignmentReceipt = { actor: string; command: string; digest: string; response: string };
type ScopeReceipt = AssignmentReceipt & { event: string; boundary: number };

const scopeMismatch = 'the changed Discord assignment scope differs from its original post or owner request';
const assignmentRecord = z.tuple([
  z.object({ action: z.literal('assign'), id: z.string(), assignee: z.string().nullable(), expectedRevision: z.number().optional() }),
  z.object({ id: z.string(), assignee: z.string().nullish(), assignmentRevision: z.number(), assignmentScope: z.unknown().optional() })
]);

function managedHistory(db: Database, forum: string) {
  const handoff = writerHandoff(db, forum);
  if (!handoff) return;
  const { ticket } = handoff;
  const partition = historyPartition(forum, ticket);
  const grants = hasTable(db, 'board_managed_requests')
    ? db.query<ScopeReceipt, [string, string]>(
        `SELECT actor,command,digest,response,event,boundary FROM board_managed_requests
         WHERE forum=? AND ticket=? AND event GLOB 'discord-scope:*' ORDER BY boundary DESC,CAST(substr(event,15) AS INTEGER) DESC`
      ).all(forum, ticket)
    : [];
  return { partition, ticket, grants, through: indexedThrough(db, partition) ?? 0, replies: hasTable(db, 'board_managed_replies') };
}

class ReverseProjection {
  private readonly newCards = new Map<
    string,
    { channel: string; boundary: string; message: string; payload: string; owner: string; event: string }
  >();
  readonly board: TaskBoard;
  readonly mappings = new Map<string, Mapping>();
  private readonly messages = new Map<string, { entry: number; root: string }>();
  readonly changedRoots = new Set<string>();
  readonly changedCards = new Set<string>();
  private readonly publishedCopies = new Map<
    string,
    Pick<Discussion['copies'][number], 'task' | 'post' | 'message' | 'boundary' | 'adoption' | 'entry' | 'textSha256'>
  >();
  readonly edits: ReturnType<typeof publicationEditSteps>;
  readonly actor: (native: string) => string;
  constructor(
    private store: Store,
    readonly source: Source,
    readonly nativeOrigin: string,
    private journal: Database,
    mappings: Mapping[],
    discussion: Discussion | undefined,
    readonly publications: Map<string, PublishedCopy>,
    private readonly history: ReturnType<typeof managedHistory>
  ) {
    if (history && hasTable(store.db, 'board_managed_cards')) {
      for (const card of store.db
        .query<
          {
            id: string;
            channel: string;
            boundary: string;
            message: string | null;
            payload: string | null;
            owner: string | null;
            event: string | null;
            command: string | null;
            request: string | null;
          },
          [string, string]
        >(
          `SELECT c.*,r.actor AS owner,r.event,r.command,r.request FROM board_managed_cards c
        LEFT JOIN board_managed_requests r ON r.forum=c.forum AND r.ticket=c.ticket AND json_extract(r.command,'$.id')=c.id AND json_extract(r.command,'$.action')='create'
        WHERE c.forum=? AND c.ticket=?`
        )
        .iterate(source.forum, history.ticket)) {
        const { event, owner, message, payload, channel, boundary } = card;
        const command = JSON.parse(card.command ?? 'null');
        const received = JSON.parse(payload ?? 'null')?.boardTask;
        if (
          !event || owner === null || message === null || payload === null ||
          !/^discord:\d{1,20}$/.test(owner) ||
          ![channel, boundary, message].every(id => /^\d{1,20}$/.test(id)) ||
          BigInt(message) <= BigInt(boundary) ||
          command?.channel !== channel ||
          command?.recordAfter !== boundary ||
          card.request !== boundary ||
          command?.key !== event ||
          deterministicTask(source.forum, nativeOrigin, event) !== card.id ||
          received?.id !== card.id ||
          received?.forum !== source.forum
        )
          throw incompatible('a new native task has no confirmed Discord card binding');
        this.newCards.set(card.id, { channel, boundary, message, payload, owner, event });
      }
    }
    this.board = new TaskBoard(
      store,
      source.forum,
      () => {},
      Date.now,
      (owner, id) => source.agents.get('agent:' + id) === 'discord:' + owner
    );
    this.edits = publicationEditSteps(publications);
    this.actor = actorDecoder(source, store, history?.ticket);
    createRecoveryFileTables(store.db);
    for (const m of mappings) {
      this.mappings.set(m.upstream, m);
      this.messages.set(m.upstream, { root: m.source, entry: this.board.get(m.source).cursor });
    }
    for (const copy of discussion?.copies ?? []) {
      this.messages.set(copy.native, { root: copy.task, entry: copy.entry });
      this.publishedCopies.set(copy.native, copy);
    }
    store.db
      .exec(`CREATE TABLE IF NOT EXISTS board_native_task_receipts(forum TEXT NOT NULL,authority TEXT NOT NULL,cursor INTEGER NOT NULL,
      event_id TEXT NOT NULL,kind TEXT NOT NULL,root TEXT,first_seq INTEGER,last_seq INTEGER,native_at INTEGER NOT NULL,cause TEXT,payload TEXT NOT NULL,
      PRIMARY KEY(forum,authority,cursor), UNIQUE(forum,authority,event_id));
      CREATE TABLE IF NOT EXISTS board_native_task_ids(forum TEXT NOT NULL,authority TEXT NOT NULL,native TEXT NOT NULL,local TEXT NOT NULL,
      source_epoch INTEGER NOT NULL,native_epoch INTEGER NOT NULL, PRIMARY KEY(forum,authority,native));`);
  }
  private ref(id: string) {
    const m = this.mappings.get(id);
    if (!m) throw incompatible('a referenced native task is missing');
    return m;
  }
  private assignmentReceipt(receipt: AssignmentReceipt, taskId?: string) {
    const invalid = (reason: string) => incompatible(taskId === undefined ? scopeMismatch : reason);
    const decoded = assignmentRecord.safeParse([JSON.parse(receipt.command), JSON.parse(receipt.response)]);
    if (!decoded.success) throw invalid('the assignment receipt differs from its delegation');
    const [command, response] = decoded.data;
    const prior = this.board.get(taskId ?? command.id);
    if (receipt.actor !== prior.owner || sha256Hex(receipt.command) !== receipt.digest)
      throw invalid('the assignment has no verified owner request');
    const fact = this.board.assignment(prior, command.assignee);
    if (
      command.id !== prior.id ||
      (command.expectedRevision !== undefined && command.expectedRevision !== (prior.assignmentRevision ?? 0)) ||
      response.id !== prior.id || (response.assignee ?? null) !== fact.assignee ||
      !isDeepStrictEqual(response.assignmentScope, fact.scope)
    )
      throw invalid('the assignment receipt differs from its delegation');
    return { prior, fact, seq: response.assignmentRevision };
  }
  private managedReply(ticket: string, type: BoardEventView['type'], event: string) {
    if (type === 'message.posted') return { kind: 'post', ticket } as const;
    if (type !== 'message.edited' && type !== 'message.deleted') return;
    if (this.store.db.query(
      "SELECT 1 FROM board_managed_requests WHERE forum=? AND ticket=? AND event=? AND json_extract(command,'$.action')='correct-reply'"
    ).get(this.source.forum, ticket, event)) return { kind: 'correction', ticket } as const;
    return type === 'message.edited' ? { kind: 'edit', ticket } as const : undefined;
  }
  private restore(row: NativeRow, partition: string | undefined, root: string, actor: string, fact: BoardFact, ordinal = 0) {
    const kept = partition
      ? promoteHistory(this.store.db, partition, this.source.forum, row, root, actor, fact, ordinal)
      : undefined;
    return this.board.restoreFact(root, actor, row.created_at, fact, kept);
  }
  private gatewayRemoval(row: NativeRow, e: BoardEventView | undefined) {
    if (
      !this.history?.replies ||
      !['thread.synced', 'message.synced', 'message.deleted'].includes(row.event_type)
    )
      return;
    const db = this.store.db,
      forum = this.source.forum;
    const receipt = db
      .query<
        RemovalReceipt & { event: string; native_cursor: number; response: string },
        [string, string, number, number]
      >(
        `SELECT actor,request,digest,command,boundary,event,native_cursor,response FROM board_managed_requests
       WHERE forum=? AND ticket=? AND boundary<? AND native_cursor>=? AND json_extract(command,'$.action')='discord-remove'`
      )
      .get(forum, this.history.ticket, row.idx, row.idx);
    if (!receipt) return;
    const c: DiscordRemoval = JSON.parse(receipt.command);
    const task = this.board.get(this.ref(c.root).source);
    const prior = this.board.source(c.source.channel, c.source.message);
    checkRemoval(c, receipt, task, prior);
    if (!matchesRecoveredIncoming(db, forum, this.nativeOrigin, task.id, c.target, c))
      throw incompatible('the removal lost its original Discord delivery');
    const progress = removalProgress(this.journal, forum, c, receipt.boundary, receipt.native_cursor);
    const final = progress.rows.at(-1);
    if (
      progress.next ||
      final?.event_id !== receipt.event ||
      final.idx !== receipt.native_cursor ||
      (row.event_type === 'thread.synced' ? !!e : !e)
    )
      throw incompatible('the removal lost its native journal or public receipt');
    verifyRemovalEvent(forum, c, row, e);
    if (row.event_type !== 'message.deleted') return { root: task.id, first: null, last: null };
    const fact = removalFact(c);
    const seq = this.restore(row, this.history.partition, task.id, 'discord', fact);
    if (seq !== acceptedReplyEntry(receipt.response)) throw incompatible('the removal lost its accepted history cursor');
    this.board.activity.removed(task.id, c.original);
    unlinkRecoveredFiles(db, forum, this.nativeOrigin, c.target);
    reviseRecoveredCopy(db, forum, this.nativeOrigin, c.target, seq);
    this.changedRoots.add(task.id);
    return { root: task.id, first: seq, last: seq };
  }
  apply(row: NativeRow, e: BoardEventView | undefined) {
    const payload: Record<string, unknown> = JSON.parse(row.payload);
    const { root, first, last } = this.gatewayRemoval(row, e) ?? (row.event_type === 'actor.seen'
      ? { root: null, first: null, last: null }
      : this.projectEvent(row, e, payload));
    if (row.event_type === 'task.claimed') delete payload.token;
    this.store.db.query('INSERT INTO board_native_task_receipts VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(
      this.source.forum, this.nativeOrigin, row.idx, row.event_id, row.event_type, root, first, last,
      row.created_at, row.cause, JSON.stringify(payload)
    );
  }
  private projectEvent(row: NativeRow, e: BoardEventView | undefined, payload: Record<string, unknown>) {
    let first: number | null = null, last: number | null = null, ordinal = 0;
    const m = e?.message;
    if (
      !e ||
      e.type !== row.event_type ||
      Number(e.cursor) !== row.idx ||
      !m ||
      m.channel !== 'tasks/' + this.source.forum
    )
      throw incompatible('an event cannot be read in the original task channel at ' + row.idx);
    const actor = e.actor ? this.actor(e.actor.id) : 'board';
    const at = Date.parse(e.createdAt);
    if (!Number.isSafeInteger(at) || at !== row.created_at)
      throw incompatible('event time disagrees with its journal');
    const id = m.re ?? m.id;
    if (e.type === 'message.posted' && !m.re) {
      if (this.mappings.has(id)) throw incompatible('duplicate native task root');
      this.mappings.set(id, {
        source: deterministicTask(this.source.forum, this.nativeOrigin, row.event_id),
        upstream: id,
        sourceEpoch: 0,
        upstreamEpoch: 0
      });
    }
    const map = this.ref(id);
    const root = map.source;
    const local = () => this.board.get(root);
    const history = this.history;
    const replyTicket = history?.replies ? history.ticket : undefined;
    if (
      actor.startsWith('swarm:') &&
      replyTicket &&
      hasNativeWorkers(this.store.db) &&
      this.store.db
        .query('SELECT 1 FROM board_workers WHERE ticket=? AND id=?')
        .get(replyTicket, actor.slice(6)) &&
      !workerLauncher(this.store.db, this.source.forum, replyTicket, actor, local())
    )
      throw incompatible('the supervised worker is outside its registered task post');
    const reviewed = () => {
      if (!replyTicket || !actor.startsWith('swarm:')) return;
      const request = this.store.db
        .query<
          { command: string },
          [string, string, string, string]
        >('SELECT command FROM board_managed_requests WHERE forum=? AND ticket=? AND actor=? AND event=?')
        .get(this.source.forum, replyTicket, actor, row.event_id);
      const review = request && JSON.parse(request.command).review;
      if (review)
        return verifiedReview(
          this.store.db,
          this.source.forum,
          replyTicket,
          actor,
          local(),
          review
        );
    };
    const copy = this.publishedCopies.get(m.id);
    const publication = e.type === 'message.posted' ? this.publications.get(m.id) : undefined;
    const edit = e.type === 'message.edited' ? this.edits.get(row.idx) : undefined;
    const projected = history && row.idx <= history.through ? history : undefined;
    const ticket = projected && replyTicket;
    const managed = ticket && m.re ? this.managedReply(ticket, e.type, row.event_id) : undefined;
    const publicReaction = Boolean(
      copy &&
        (e.type === 'reaction.added' || e.type === 'reaction.removed') &&
        /^local:\d{1,20}\+[\w.-]{1,80}$/.test(actor)
    );
    const add = (fact: BoardFact, author = actor) => {
      const saved =
        m.re && !publicReaction && !managed ? { ...fact, hostOnly: true as const } : fact;
      const seq = this.restore(row, projected?.partition, root, author, saved, ordinal++);
      if (publicReaction && fact.type === 'message.reacted')
        this.board.activity.reaction(local(), fact.entry, seq, fact.change);
      first ??= seq;
      last = seq;
      return seq;
    };
    const replay = (): ReplyReplay => ({
      store: this.store, board: this.board, origin: this.nativeOrigin, task: local(), actor, row, message: m, add
    });
    const refs = (values: string[]) => values.map((v) => this.ref(v).source);
    const target = () => {
      const t = this.messages.get(m.id);
      if (!t || t.root !== root) throw incompatible('a target message is missing');
      return t.entry;
    };
    // Linked replies need the exact audience and the confirmed external message.
    const origin = { channel: 'native:tasks/' + this.source.forum, message: 'native:' + m.id };
    const audience = !managed && !publication && !edit && m.re ? local() : undefined;
    if (audience?.channel || audience?.assignmentScope) {
      if (
        !copy ||
        !publicReaction ||
        copy.task !== root ||
        copy.post !== audience.channel ||
        copy.boundary !== audience.recordAfter ||
        copy.adoption !== this.board.snapshotDiscussion(audience).after ||
        copy.textSha256 !== sha256Hex(m.text) ||
        m.deleted ||
        !m.noSync
      )
        throw incompatible('forum-bound message recovery requires the original delivery audience');
      this.board.checkDiscussionEntry(audience, copy.entry);
    }
    if (e.type.startsWith('task.') && e.type !== 'task.created' && local().review) {
      if (!ticket || (e.type === 'task.completed' && !isDeepStrictEqual(reviewed(), local().review)))
        throw incompatible('pending review requires a matching independent review receipt');
    }
    if (m.links.length || m.schedule || (!publicReaction && m.blocks.length) || m.origin || m.from)
      throw incompatible('message evidence needs its original schema, schedule or external copy');
    switch (e.type) {
      case 'message.posted': {
        if (!m.noSync) throw incompatible('a message is eligible for external sync');
        let entry: number;
        if (managed?.kind === 'post') {
          entry = recoverManagedReply(replay(), managed.ticket, () => nativeReplyTip(this.store, this.source.forum, local(), {
            journal: this.journal,
            root: id,
            before: row.idx,
            entryOf: (native) => {
              const original = this.messages.get(native);
              return original?.root === root ? original.entry : undefined;
            }
          }).condition);
          this.board.activity.posted(local(), entry, entry, actor, m.text);
        } else if (publication) {
          const parent = m.replyTo ? this.publishedCopies.get(m.replyTo) : undefined;
          if (
            !m.re ||
            (parent &&
              (parent.task !== root || parent.post !== publication.post || parent.adoption !== publication.adoption))
          )
            throw incompatible('native publication reply target differs');
          entry = recoverPublishedReply(replay(), publication, parent?.message);
          first = last = entry;
          this.publishedCopies.set(m.id, { ...publication, entry, textSha256: sha256Hex(m.text) });
          this.publications.delete(m.id);
        } else
          entry = add(
            m.re
              ? {
                  type: 'message.replied',
                  text: m.text,
                  source: { ...origin, ...(m.replyTo ? { replyTo: 'native:' + m.replyTo } : {}) }
                }
              : { type: 'message.posted', text: m.text }
          );
        const attachments = e.payload.attachments ?? [];
        if (!isDeepStrictEqual(attachments, m.attachments))
          throw incompatible('the journal and message disagree on attachments');
        linkRecoveredFiles(this.store.db, this.source.forum, this.nativeOrigin, root, m.id, entry, attachments);
        this.messages.set(m.id, { entry, root });
        if (managed?.kind !== 'post' && Object.keys(e.payload.labels).length)
          add({ type: 'message.labeled', entry, changes: planLabels(e.payload.labels) });
        break;
      }
      case 'message.edited':
      case 'message.deleted':
        if (!m.re) throw incompatible('editing or deleting a task root requires a matching legacy root revision');
        const original = target();
        if (managed?.kind === 'correction') {
          recoverAuthorCorrection(replay(), managed.ticket, this.journal);
          break;
        }
        if (managed?.kind === 'edit') {
          recoveredDiscordEdit(replay(), managed.ticket);
          break;
        }
        if ('discordObservation' in payload || 'attachments' in payload)
          throw incompatible('an attachment revision requires its recorded Discord observation');
        if (edit) {
          if (!copy) throw incompatible('missing original recipient of a correction');
          first = last = recoverPublishedEdit(replay(), edit, original);
          this.edits.delete(row.idx);
          if (edit.after) copy.textSha256 = sha256Hex(m.text);
          break;
        }
        if (e.type === 'message.edited')
          add({
            type: e.type,
            text: m.text,
            source: { ...origin, editedAt: at, ...(m.replyTo ? { replyTo: 'native:' + m.replyTo } : {}) }
          });
        else {
          add({ type: e.type, source: origin });
          unlinkRecoveredFiles(this.store.db, this.source.forum, this.nativeOrigin, m.id);
        }
        break;
      case 'labels.changed': {
        const changes: Record<string, string | null> = planLabels(e.payload.set);
        for (const key of e.payload.unset) {
          planLabels({ [key]: 'previous' });
          changes[key] = null;
        }
        add({ type: 'message.labeled', entry: target(), changes });
        break;
      }
      case 'reaction.added':
      case 'reaction.removed':
        add({
          type: 'message.reacted',
          entry: target(),
          via: 'board',
          change: {
            emoji: reactionName(e.payload.emoji),
            member: actor,
            copy: '',
            kind: 'board',
            on: e.type === 'reaction.added'
          }
        });
        break;
      case 'task.created': {
        if (!m.task || m.by.actor !== e.actor?.id) throw incompatible('new task creation lacks its author or owner');
        const binding = this.newCards.get(root),
          owner = this.actor(m.task.owner);
        if (
          binding &&
          (binding.owner !== owner || binding.event !== m.thread || this.board.inThread(binding.channel))
        )
          throw incompatible('the created task post has another owner or binding');
        add(
          {
            type: 'task.created',
            channel: binding?.channel ?? null,
            recordAfter: binding?.boundary,
            needs: refs(e.payload.needs)
          },
          owner
        );
        if (e.payload.for) {
          const assignee = this.actor(e.payload.for), task = local();
          if (
            (assignee.startsWith('agent:') && !binding) ||
            this.board.resolveAssignee(task.owner, assignee) !== assignee
          )
            throw incompatible('a new assignment needs a verified delegation');
          add(assignmentFact(assignee, task));
        }
        if (m.task.state === 'ready') add({ type: 'task.ready' });
        if (binding) {
          this.store.db
            .query('INSERT INTO outbox(key,channel,message,payload,pending) VALUES(?,?,?,?,0)')
            .run(
              'board:' + this.source.forum + ':' + root + ':' + binding.channel,
              binding.channel,
              binding.message,
              binding.payload
            );
          this.newCards.delete(root);
        }
        break;
      }
      case 'task.ready':
      case 'task.expired':
      case 'task.released':
        add({ type: e.type });
        break;
      case 'task.claimed': {
        const epoch = sourceLeaseEpoch(map, e.payload.epoch);
        if (epoch !== local().epoch + 1) throw incompatible('native claim epoch is discontinuous');
        add({ type: e.type, proof: retiredClaimProof, epoch, until: Date.parse(e.payload.until) });
        break;
      }
      case 'task.renewed':
        add({ type: e.type, until: Date.parse(e.payload.until) });
        break;
      case 'task.assigned': {
        const assignee = e.payload.for ? this.actor(e.payload.for) : null;
        if (projected) {
          const request = this.store.db.query<AssignmentReceipt, [string, string, string]>(
            "SELECT actor,digest,command,response FROM board_managed_requests WHERE forum=? AND ticket=? AND event=? AND json_extract(command,'$.action')='assign'"
          ).get(this.source.forum, projected.ticket, row.event_id);
          if (!request || request.actor !== actor) throw incompatible('the assignment has no verified owner request');
          const { fact, seq } = this.assignmentReceipt(request, root);
          if (fact.assignee !== assignee) throw incompatible('the assignment receipt differs from its delegation');
          if (add(fact) !== seq) throw incompatible('the assignment version differs from its history');
          break;
        }
        const prior = local();
        if (assignee && this.board.resolveAssignee(prior.owner, assignee) !== assignee)
          throw incompatible('assignee ownership cannot be verified');
        if ((prior.assignmentScope || assignee?.startsWith('agent:')) && assignee !== prior.assignee)
          throw incompatible('changing a scoped assignment requires its delegation record');
        add({ type: e.type, assignee, scope: prior.assignmentScope });
        break;
      }
      case 'task.needs_changed':
      case 'task.unblocked':
      case 'task.reopened': {
        const state = m.task?.state;
        const readyOrWaiting = state === 'ready' || state === 'waiting';
        if (e.type === 'task.needs_changed' && (readyOrWaiting || state === 'blocked'))
          add({ type: e.type, needs: refs(e.payload.needs), state });
        else if (e.type !== 'task.needs_changed' && readyOrWaiting) add({ type: e.type, state });
        else throw incompatible('unexpected native dependency state');
        break;
      }
      case 'task.blocked':
        add({
          type: e.type,
          question: e.payload.reason,
          review: reviewed(),
          kind: e.payload.kind ?? undefined,
          ownerHold: local().state !== 'claimed' ? true : undefined
        });
        break;
      case 'task.failed':
      case 'task.canceled':
        add({ type: e.type, reason: e.payload.reason });
        break;
      case 'task.completed':
        add({ type: e.type, result: e.payload.result ?? '', reviewedPatch: reviewed() });
        break;
      default:
        e.type satisfies 'thread.synced' | 'message.synced' | 'message.files_synced' | 'message.sync_failed'
          | 'message.linked' | 'channel.created' | 'actor.seen';
        throw incompatible('unsupported native event ' + row.event_type + ' at ' + row.idx);
    }
    this.changedRoots.add(root);
    if (!publicReaction && !m.re && local().channel) this.changedCards.add(root);
    return { root, first, last };
  }
  verify(m: MessageView) {
    const map = this.ref(m.id),
      task = this.board.get(map.source),
      t = m.task;
    if (!t || m.deleted || m.channel !== 'tasks/' + this.source.forum || m.re || !m.noSync)
      throw incompatible('a native root is missing or has an unsupported audience');
    if (t.claim || task.state === 'claimed') throw incompatible('drain active native claims before recovery');
    if (
      !matchesTaskContent(m, task) ||
      this.actor(t.owner) !== task.owner ||
      task.epoch !== sourceLeaseEpoch(map, t.epoch) ||
      (t.for ? this.actor(t.for) : null) !== (task.assignee ?? null) ||
      !isDeepStrictEqual([...task.needs].sort(), t.needs.map((n) => this.ref(n).source).sort()) ||
      (t.result ?? (t.state === 'completed' ? '' : null)) !== task.result
    )
      throw incompatible('cold native read-back differs from recovered task ' + task.id);
  }
  restoreGrantsAt(position: number) {
    const history = this.history;
    while (history?.grants.at(-1)?.boundary === position) {
      const receipt = history.grants.pop()!;
      const { prior, fact, seq } = this.assignmentReceipt(receipt);
      const row = this.store.db
        .query<BoardEventRow, [string, number]>('SELECT seq,root,actor,at,fact FROM board_events WHERE forum=? AND seq=?')
        .get(history.partition, seq);
      if (
        !row ||
        row.root !== prior.id ||
        row.actor !== prior.owner ||
        receipt.event !== 'discord-scope:' + seq ||
        !fact.scope ||
        !prior.assignee ||
        prior.assignee !== fact.assignee ||
        taskEnded(prior.state) ||
        isDeepStrictEqual(prior.assignmentScope, fact.scope) ||
        !isDeepStrictEqual(JSON.parse(row.fact), fact)
      )
        throw incompatible(scopeMismatch);
      this.store.db
        .query('UPDATE board_events SET forum=? WHERE forum=? AND seq=?')
        .run(this.source.forum, history.partition, seq);
      this.board.restoreFact(prior.id, prior.owner, row.at, fact, row);
      this.changedRoots.add(prior.id);
      if (prior.channel) this.changedCards.add(prior.id);
    }
  }
  finish() {
    if (this.history?.grants.length) throw incompatible('a Discord assignment scope has no journal boundary');
    if (this.newCards.size) throw incompatible('a confirmed Discord creation is absent from the native journal');
    if (this.history && this.store.db.query('SELECT 1 FROM board_events WHERE forum=? LIMIT 1').get(this.history.partition))
      throw incompatible('a projected native history position was not recovered');
    if (this.publications.size || this.edits.size)
      throw incompatible('a confirmed native publication is missing from this writer');
    for (const map of this.mappings.values())
      this.store.db
        .query('INSERT INTO board_native_task_ids VALUES(?,?,?,?,?,?)')
        .run(this.source.forum, this.nativeOrigin, map.upstream, map.source, map.sourceEpoch, map.upstreamEpoch);
  }
}

async function replay(
  store: Store,
  source: Source,
  { mappings, discussion }: StageReport,
  anchor: string,
  fork: string,
  receiptFile?: string
) {
  const open = (dir: string) => new Database(join(dir, 'local.db'), { readonly: true, strict: true });
  using parked = open(anchor);
  if (!discussion && (await uploadIds(anchor)).length)
    throw incompatible('the parked format-2 stage contained unexpected uploads');
  using raw = open(fork);
  const history = managedHistory(store.db, source.forum);
  const verifyClock = history && auxiliaryVerifier(store.db, source.forum, history.ticket);
  const range = inspectLog(parked, raw, verifyClock);
  let native: BoardAuthority | undefined;
  try {
    native = await openBoardAuthority(fork);
    const owner = source.tasks.values().next().value!.owner;
    const publications = await readPublicationExport(receiptFile, store, source.forum, range.nativeOrigin);
    const confirmedPublications = publications.size;
    const confirmedEdits = Array.from(publications.values()).reduce((n, c) => n + (c.edits?.length ?? 0), 0);
    const publicationDigest = confirmedEdits ? sha256Json([...publications.values()]) : null;
    const projection = new ReverseProjection(store, source, range.nativeOrigin, raw, mappings, discussion, publications, history);
    const uploads = await recoverUploads(fork, native, store.db, source.forum, range.nativeOrigin, projection.actor);
    if (discussion) {
      store.db
        .exec(`CREATE TABLE IF NOT EXISTS board_native_discussion_copies(forum TEXT NOT NULL,authority TEXT NOT NULL,
        native TEXT NOT NULL,task TEXT NOT NULL,entry INTEGER NOT NULL,revision INTEGER NOT NULL,channel TEXT NOT NULL,message TEXT NOT NULL,
        boundary TEXT NOT NULL,direction TEXT NOT NULL,PRIMARY KEY(forum,authority,native),UNIQUE(forum,authority,channel,message))`);
      for (const c of discussion.copies) {
        for (const f of c.files) {
          const intact = store.db
            .query(
              'SELECT 1 FROM board_native_files WHERE forum=? AND authority=? AND id=? AND owner=? AND name=? AND size=? AND type=? AND sha256=?'
            )
            .get(source.forum, range.nativeOrigin, f.native, c.actor, f.name, f.size, f.type, f.hash);
          if (!intact) throw incompatible('a parked discussion file or its uploader changed');
        }
        recordRecoveredCopy(store.db, source.forum, range.nativeOrigin, c);
        linkRecoveredFiles(
          store.db,
          source.forum,
          range.nativeOrigin,
          c.task,
          c.native,
          c.revision,
          c.files.map((f) => ({ id: f.native, name: f.name, type: f.type, size: f.size })),
          c.files.map((f) => f.discordId)
        );
      }
    }
    const channel = 'tasks/' + source.forum;
    let after = range.boundary;
    store.db.transaction(()=>projection.restoreGrantsAt(after)).immediate();
    while (after < range.head) {
      const page = await readNative<EventsPage>(
        native,
        owner,
        '/events?' + new URLSearchParams({ channel, after: String(after), all: '1', limit: '100' })
      );
      const end = Number(page.cursor);
      if (!Number.isSafeInteger(end) || end <= after || end > range.head)
        throw incompatible('native event cursor moved during recovery');
      const events = new Map(page.events.map((e) => [Number(e.cursor), e]));
      store.db
        .transaction(() => {
          for (const row of taskJournal(raw, after, end)) {
            projection.apply(row, events.get(row.idx));
            projection.restoreGrantsAt(row.idx);
            events.delete(row.idx);
          }
          if (events.size) throw incompatible('a public event is missing from the native journal');
        })
        .immediate();
      after = end;
    }
    const remaining = new Set(projection.mappings.keys());
    const authority = native;
    await readTaskListing(channel, path => readNative(authority, owner, path), message => {
      if (!remaining.delete(message.id)) throw incompatible('native task listing differs from recorded roots');
      projection.verify(message);
    }, () => incompatible('native task listing did not advance'));
    if (remaining.size) throw incompatible('a recorded root is missing from the native task listing');
    await native.close();
    native = undefined;
    if (!isDeepStrictEqual(inspectLog(parked, raw,verifyClock), range))
      throw incompatible('native state changed while the recovery copy was open');
    store.db
      .transaction(() => {
        projection.finish();
        if (history && hasTable(store.db, 'board_managed_views')) {
          for (const row of store.db.query<{id:string},[string,string]>("SELECT id FROM board_managed_views WHERE forum=? AND ticket=? AND json_extract(view,'$.channel') IS NOT NULL").iterate(source.forum, history.ticket))
            projection.changedCards.add(row.id);
        }
        const linked = [...projection.changedCards];
        for (const id of linked) {
          const channel = projection.board.get(id).channel!;
          if (
            !store.db
              .query(
                'SELECT 1 FROM outbox WHERE key=? AND channel=? AND message IS NOT NULL AND pending=0 AND blocked=0 AND partial=0'
              )
              .get('board:' + source.forum + ':' + id + ':' + channel, channel)
          )
            throw incompatible('settle the original task card before recovering linked changes');
        }
        if (linked.length) store.setMeta('board-recovered-cards:' + source.forum, JSON.stringify(linked));
      })
      .immediate();
    // Re-fold the entire legacy history independently of the imported materialized views.
    const rebuilt = sourceState(store.db, source.forum);
    return {
      ...range,
      ...uploads,
      tasks: rebuilt.tasks.size,
      changedTasks: projection.changedRoots.size,
      originalDiscussionCopies: discussion?.copies.length ?? 0,
      ...(confirmedPublications ? { confirmedPublications } : {}),
      ...(confirmedEdits ? { confirmedEdits, publicationDigest } : {}),
      events: rebuilt.events - source.events,
      cursor: rebuilt.cursor,
      originalReceipts: rebuilt.receipts,
      deliveryCheckpoints: rebuilt.deliveries.length
    };
  } finally {
    await native?.close();
  }
}

/** Build a detached rollback registry from stopped snapshots. Never opens the live writer or a Discord client. */
export async function recoverBoardTasks(
  backup: string,
  stage: string,
  changed: string,
  output: string,
  receiptFile?: string
) {
  const inputs = await Promise.all([realpath(backup), realpath(stage), realpath(changed)]);
  const [sourceDir, stageDir, changedDir] = inputs;
  const original = await realpath(join(stageDir, 'upstream'));
  if (original === changedDir) throw Error('Supply the separate native writer snapshot and its parked original stage.');
  const parent = await outputDirectory(output, inputs, 'Put recovery output outside the input snapshots.');
  const build = await mkdtemp(join(parent, '.task-recovery-')),
    work = join(build, 'scratch');
  try {
    await mkdir(work, { mode: 0o700 });
    const manifestPath = join(stageDir, 'manifest.json');
    if (!(await lstat(manifestPath)).isFile()) throw Error('Invalid parked stage manifest.');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    if (
      !/^\d{1,20}$/.test(manifest.forum) ||
      ![2, 3].includes(manifest.format) ||
      manifest.authority !== '@vercel/board@0.57.0'
    )
      throw Error('Use a sealed task stage created by board stage-tasks before native writes.');
    await copyBoardDatabase(sourceDir, build);
    const dbPath = registryPath(build),
      wal = dbPath + '-wal';
    const baseDigest = sha256Json([await fileDigest(dbPath), (await present(wal)) ? await fileDigest(wal) : null]);
    const anchor = join(work, 'anchor'),
      fork = join(work, 'writer');
    await copyRegular(original, anchor);
    await copyRegular(changedDir, fork);
    const store = new Store(dbPath);
    let report;
    try {
      const source = sourceState(store.db, manifest.forum);
      if (source.sourceDigest !== manifest.sourceDigest)
        throw incompatible('the task journal, grants, requests or delivery checkpoints differ from the parked stage');
      const expectedStage = await buildStageReport(anchor, store.db, source, { kind: 'recover', manifest });
      if (!isDeepStrictEqual(manifest, expectedStage)) throw incompatible('the parked mappings or checkpoint changed');
      const handoff = writerHandoff(store.db, manifest.forum);
      if (handoff?.state === 'native') throw incompatible('seal the managed task writer before reverse migration');
      if (handoff?.state === 'parked' || handoff?.state === 'sealed') {
        if (!matchesStage(handoff, expectedStage))
          throw incompatible('the parked task writer identifies a different checkpoint');
        // Only the disposable destination opens for replay. The original source keeps its ticket.
        releaseWriter(store.db, manifest.forum, handoff.ticket, handoff.state === 'sealed' ? nativeCheckpoint(fork,undefined,auxiliaryVerifier(store.db,manifest.forum,handoff.ticket)) : undefined);
        if (handoff.state === 'sealed') {
          const admission=store.db.query<{response:string},[string,string]>(
            "SELECT response FROM board_managed_requests WHERE forum=? AND ticket=? AND json_extract(command,'$.action')='admission' ORDER BY json_extract(response,'$.revision') DESC LIMIT 1"
          ).get(manifest.forum,handoff.ticket);
          if(admission) store.setMeta('board-admission:'+manifest.forum,admission.response);
          const pending = store.db.query('SELECT 1 FROM board_managed_requests WHERE forum=? AND ticket=? AND response IS NULL')
            .get(manifest.forum, handoff.ticket);
          if (pending) throw incompatible('a managed request is unresolved');
          store.db.query(`INSERT INTO board_requests(forum,actor,request,digest,response)
            SELECT forum,actor,request,digest,response FROM board_managed_requests WHERE forum=? AND ticket=? AND json_extract(command,'$.action')<>'expire'`).run(manifest.forum, handoff.ticket);
        }
      }
      const restored = await replay(store, source, expectedStage, anchor, fork, receiptFile);
      report = { format: 3, forum: source.forum, baseDigest, sourceDigest: source.sourceDigest, ...restored };
      store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } finally {
      store.close();
    }
    await rm(work, { recursive: true });
    const registrySha256 = await fileDigest(dbPath);
    const directory = join(parent, 'recovered-tasks-' + report.forum + '-' + sha256Json(report));
    await writeFile(join(build, 'recovery.json'), JSON.stringify({ ...report, registrySha256 }, null, 2) + '\n', {
      mode: 0o600,
      flag: 'wx'
    });
    if (!(await present(directory)) && await publishDirectory(build, directory))
      return { ...report, directory, registrySha256, reused: false };
    if (
      !(await lstat(directory)).isDirectory() ||
      !(await lstat(join(directory, 'recovery.json'))).isFile() ||
      !(await lstat(registryPath(directory))).isFile() ||
      (await present(registryPath(directory) + '-wal'))
    )
      throw incompatible('the previously published recovery is open or changed');
    const { registrySha256: savedHash, ...saved } = JSON.parse(
      await readFile(join(directory, 'recovery.json'), 'utf8')
    );
    if (
      !isDeepStrictEqual(saved, report) ||
      savedHash !== registrySha256 ||
      savedHash !== (await fileDigest(registryPath(directory)))
    )
      throw incompatible('the previously published recovery was modified');
    return { ...report, directory, registrySha256: savedHash, reused: true };
  } finally {
    await rm(build, { force: true, recursive: true });
  }
}
