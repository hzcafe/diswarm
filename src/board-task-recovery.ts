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
import { deterministicTask, assignmentIdentity } from './board-task-stage.js';
import { auxiliaryVerifier } from './board-lease-clock.js';
import { historyPartition, indexedThrough, promoteHistory } from './board-managed-history.js';
import { writerHandoff, releaseWriter } from './board-writer-park.js';
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { BoardEventView, EventsPage, MessageView } from '@vercel/board';
import { boardPrincipal, openBoardAuthority, principalPrefix } from './board-authority.js';
import { copyBoardDatabase, copyRegular, present } from './board-backup.js';
import { createRecoveryFileTables, linkRecoveredFiles, recoverUploads, uploadIds } from './board-recovered-files.js';
import { discussionPlan, stageDiscussion, type Discussion } from './board-task-discussion.js';
import { planLabels } from './board-labels.js';
import { readPublicationExport, type PublishedCopy } from './board-publication.js';
import { publicationEditSteps, recoverPublishedEdit, recoverPublishedReply } from './board-publication-recovery.js';
import { reactionName } from './board-emoji.js';
import {
  identity,
  nativeActor,
  nativeCheckpoint,
  taskLog as log,
  logColumns,
  type NativeRow,
  sourceState,
  stageReport,
  verifyTasks,
  type Mapping,
  type Source
} from './board-task-stage.js';
import { TaskBoard, type BoardFact, type Task } from './board.js';
import { Store } from './store.js';

type Authority = Awaited<ReturnType<typeof openBoardAuthority>>;
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
async function fileDigest(path: string) {
  const sum = createHash('sha256');
  for await (const chunk of createReadStream(path)) sum.update(chunk);
  return sum.digest('hex');
}
const selectLog = 'SELECT ' + logColumns + ' FROM a2_events WHERE session_id=? ORDER BY idx';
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
  const before = baseline.query<NativeRow, [string]>(selectLog).iterate(log);
  const after = changed.query<NativeRow, [string]>(selectLog).iterate(log);
  const digest = createHash('sha256');
  let boundary = 0,
    head = 0;
  for (const row of before) {
    if (!isDeepStrictEqual(after.next().value, row))
      throw incompatible('native history diverges from the parked stage');
    digest.update(JSON.stringify(row) + '\n');
    boundary = row.idx;
  }
  const nativeOrigin = digest.copy().digest('hex');
  head = boundary;
  for (const row of after) {
    if (row.idx !== head + 1) throw incompatible('native event positions have a gap');
    digest.update(JSON.stringify(row) + '\n');
    head = row.idx;
  }
  return { boundary, nativeOrigin, head, digest: digest.digest('hex') };
}
function actorDecoder(source: Source, store: Store) {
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
  const owners = new Set(Array.from(source.tasks.values(), (t) => t.owner));
  for (const actor of known) {
    const owner = source.agents.get(actor);
    const candidates = owner ? [owner] : actor.startsWith('local:') ? owners : [];
    for (const taskOwner of candidates) {
      const delegated = assignmentIdentity(actor, taskOwner, source.agents);
      if (delegated.profile) profiles.set(nativeActor(delegated), actor);
    }
  }
  const transfer=writerHandoff(store.db,source.forum);
  if(transfer && hasNativeWorkers(store.db)) {
    for(const {id} of store.db.query<{id:string},[string,string]>("SELECT id FROM board_workers WHERE forum=? AND ticket=? AND stage='ended' AND json_extract(spec,'$.id')=id").iterate(source.forum,transfer.ticket)) known.add('swarm:'+id);
  }
  if(transfer && store.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='board_managed_requests'").get()) {
    for(const {owner,assignee} of store.db.query<{owner:string;assignee:string},[string,string]>(
      "SELECT actor AS owner,json_extract(response,'$.assignee') AS assignee FROM board_managed_requests WHERE forum=? AND ticket=? AND event IS NOT NULL AND json_extract(command,'$.action') IN ('create','assign') AND json_extract(response,'$.assignee') IS NOT NULL"
    ).iterate(source.forum,transfer.ticket)) {
      const who=assignmentIdentity(assignee,owner,source.agents);
      if(who.profile && who.actor===owner) profiles.set(nativeActor(who),assignee);
    }
  }
  return (id: string) => {
    if (profiles.has(id)) return profiles.get(id)!;
    if (id.startsWith(principalPrefix)) {
      const actor = Buffer.from(id.slice(principalPrefix.length), 'base64url').toString();
      if (
        boardPrincipal(actor) === id &&
        (known.has(actor) || /^(?:discord:\d{1,20}|local:\d{1,20}\+[\w.-]{1,80})$/.test(actor))
      )
        return actor;
    }
    throw incompatible('an actor has no verified Diswarm identity mapping');
  };
}

async function readNative<T>(authority: Authority, actor: string, path: string) {
  const r = await authority.request(actor, path);
  if (!r.ok) throw incompatible('could not read ' + path.split('?')[0] + ' (' + r.status + ')');
  return (await r.json()) as T;
}

class ReverseProjection {
  private readonly grantChanges = new Map<
    number,
    { actor: string; command: string; digest: string; response: string; event: string }[]
  >();
  private readonly replyTicket?: string;
  private readonly historyThrough: number | null;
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
    discussion?: Discussion,
    readonly publications = new Map<string, PublishedCopy>(),
    private readonly history?: string
  ) {
    this.historyThrough = history ? indexedThrough(store.db, history) : null;
    const ticket = writerHandoff(store.db, source.forum)?.ticket;
    if (
      history &&
      ticket &&
      store.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='board_managed_replies'").get()
    )
      this.replyTicket = ticket;
    if (
      history &&
      ticket &&
      store.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='board_managed_requests'").get()
    ) {
      const grants = store.db
        .query<
          { actor: string; command: string; digest: string; response: string; event: string; boundary: number },
          [string, string]
        >("SELECT actor,command,digest,response,event,boundary FROM board_managed_requests WHERE forum=? AND ticket=? AND event GLOB 'discord-scope:*' ORDER BY boundary,CAST(substr(event,15) AS INTEGER)")
        .all(source.forum, ticket);
      for (const grant of grants) {
        const batch = this.grantChanges.get(grant.boundary) ?? [];
        batch.push(grant);
        this.grantChanges.set(grant.boundary, batch);
      }
    }
    if (
      history &&
      ticket &&
      store.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='board_managed_cards'").get()
    ) {
      for (const card of store.db
        .query<
          {
            id: string;
            channel: string;
            boundary: string;
            message: string;
            payload: string;
            owner: string;
            event: string;
            command: string;
            request: string;
          },
          [string, string]
        >(
          `SELECT c.*,r.actor AS owner,r.event,r.command,r.request FROM board_managed_cards c
        LEFT JOIN board_managed_requests r ON r.forum=c.forum AND r.ticket=c.ticket AND json_extract(r.command,'$.id')=c.id AND json_extract(r.command,'$.action')='create'
        WHERE c.forum=? AND c.ticket=?`
        )
        .iterate(source.forum, ticket)) {
        const command = JSON.parse(card.command ?? 'null'),
          received = JSON.parse(card.payload ?? 'null')?.boardTask;
        if (
          !card.event ||
          !/^discord:\d{1,20}$/.test(card.owner) ||
          !/^\d{1,20}$/.test(card.channel) ||
          !/^\d{1,20}$/.test(card.boundary) ||
          !/^\d{1,20}$/.test(card.message) ||
          BigInt(card.message) <= BigInt(card.boundary) ||
          command?.channel !== card.channel ||
          command?.recordAfter !== card.boundary ||
          card.request !== card.boundary ||
          command?.key !== card.event ||
          deterministicTask(source.forum, nativeOrigin, card.event) !== card.id ||
          received?.id !== card.id ||
          received?.forum !== source.forum
        )
          throw incompatible('a new native task has no confirmed Discord card binding');
        this.newCards.set(card.id, card);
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
    this.actor = actorDecoder(source, store);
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
  private gatewayRemoval(row: NativeRow, e: BoardEventView | undefined) {
    if (
      !this.replyTicket ||
      !this.history ||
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
      .get(forum, this.replyTicket, row.idx, row.idx);
    if (!receipt) return;
    const c: DiscordRemoval = JSON.parse(receipt.command);
    const task = this.board.get(this.ref(c.root).source);
    const prior = this.board.source(c.source.channel, c.source.message);
    checkRemoval(c, receipt, task, prior);
    const copy = db
      .query<
        { entry: number; revision: number },
        string[]
      >("SELECT entry,revision FROM board_native_discussion_copies WHERE forum=? AND authority=? AND task=? AND channel=? AND boundary=? AND message=? AND native=? AND direction='incoming'")
      .get(forum, this.nativeOrigin, task.id, c.source.channel, c.boundary, c.source.message, c.target);
    if (!copy || copy.entry !== c.original || copy.revision !== c.previous)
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
    if (row.event_type !== 'message.deleted') return { root: task.id, seq: null };
    const fact = removalFact(c);
    const kept = promoteHistory(
      db,
      this.history,
      forum,
      row.idx,
      row.event_id,
      task.id,
      'discord',
      row.created_at,
      fact
    );
    const seq = this.board.restoreFact(task.id, 'discord', row.created_at, fact, kept);
    if (seq !== JSON.parse(receipt.response).seq) throw incompatible('the removal lost its accepted history cursor');
    this.board.activity.removed(task.id, c.original);
    db.query('UPDATE board_native_file_links SET live=0 WHERE forum=? AND authority=? AND message=?').run(
      forum,
      this.nativeOrigin,
      c.target
    );
    db.query('UPDATE board_native_discussion_copies SET revision=? WHERE forum=? AND authority=? AND native=?').run(
      seq,
      forum,
      this.nativeOrigin,
      c.target
    );
    this.changedRoots.add(task.id);
    return { root: task.id, seq };
  }
  apply(row: NativeRow, e: BoardEventView | undefined) {
    let first: number | null = null,
      last: number | null = null;
    let root: string | null = null;
    let ordinal = 0;
    const removal = this.gatewayRemoval(row, e);
    if (removal) {
      root = removal.root;
      first = last = removal.seq;
    } else if (row.event_type !== 'actor.seen') {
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
      root = map.source;
      if (
        actor.startsWith('swarm:') &&
        this.replyTicket &&
        hasNativeWorkers(this.store.db) &&
        this.store.db
          .query('SELECT 1 FROM board_workers WHERE ticket=? AND id=?')
          .get(this.replyTicket, actor.slice(6)) &&
        !workerLauncher(this.store.db, this.source.forum, this.replyTicket, actor, this.board.get(root))
      )
        throw incompatible('the supervised worker is outside its registered task post');
      const reviewed = () => {
        if (!this.replyTicket || !actor.startsWith('swarm:')) return;
        const request = this.store.db
          .query<
            { command: string },
            [string, string, string, string]
          >('SELECT command FROM board_managed_requests WHERE forum=? AND ticket=? AND actor=? AND event=?')
          .get(this.source.forum, this.replyTicket, actor, row.event_id);
        const review = request && JSON.parse(request.command).review;
        if (review)
          return verifiedReview(
            this.store.db,
            this.source.forum,
            this.replyTicket,
            actor,
            this.board.get(map.source),
            review
          );
      };
      const copy = this.publishedCopies.get(m.id);
      const publication = e.type === 'message.posted' ? this.publications.get(m.id) : undefined;
      const edit = e.type === 'message.edited' ? this.edits.get(row.idx) : undefined;
      const managedReply =
        this.replyTicket &&
        m.re &&
        e.type === 'message.posted' &&
        this.historyThrough !== null &&
        row.idx <= this.historyThrough;
      const managedEdit =
        this.replyTicket &&
        m.re &&
        e.type === 'message.edited' &&
        this.historyThrough !== null &&
        row.idx <= this.historyThrough;
      const authorCorrection =
        this.replyTicket &&
        this.historyThrough !== null &&
        row.idx <= this.historyThrough &&
        m.re &&
        (e.type === 'message.edited' || e.type === 'message.deleted') &&
        this.store.db
          .query(
            "SELECT 1 FROM board_managed_requests WHERE forum=? AND ticket=? AND event=? AND json_extract(command,'$.action')='correct-reply'"
          )
          .get(this.source.forum, this.replyTicket, row.event_id);
      const publicReaction = Boolean(
        copy &&
          (e.type === 'reaction.added' || e.type === 'reaction.removed') &&
          /^local:\d{1,20}\+[\w.-]{1,80}$/.test(actor)
      );
      const add = (fact: BoardFact, author = actor) => {
        const saved =
          m.re && !publicReaction && !managedReply && !managedEdit && !authorCorrection ? { ...fact, hostOnly: true as const } : fact;
        const promoted =
          this.history && this.historyThrough !== null && row.idx <= this.historyThrough
            ? promoteHistory(
                this.store.db,
                this.history,
                this.source.forum,
                row.idx,
                row.event_id,
                map.source,
                author,
                at,
                saved,
                ordinal++
              )
            : undefined;
        const seq = this.board.restoreFact(map.source, author, at, saved, promoted);
        if (publicReaction && fact.type === 'message.reacted')
          this.board.activity.reaction(this.board.get(map.source), fact.entry, seq, fact.change);
        first ??= seq;
        last = seq;
        return seq;
      };
      const local = () => this.board.get(map.source);
      const refs = (values: string[]) => values.map((v) => this.ref(v).source);
      const target = () => {
        const t = this.messages.get(m.id);
        if (!t || t.root !== map.source) throw incompatible('a target message is missing');
        return t.entry;
      };
      // Linked replies need the exact audience and the confirmed external message.
      const origin = { channel: 'native:tasks/' + this.source.forum, message: 'native:' + m.id };
      if (
        !managedReply &&
        !managedEdit && !authorCorrection &&
        !publication &&
        !edit &&
        m.re &&
        (local().channel || local().assignmentScope)
      ) {
        if (
          !copy ||
          !publicReaction ||
          copy.task !== map.source ||
          copy.post !== local().channel ||
          copy.boundary !== local().recordAfter ||
          copy.adoption !== this.board.snapshotDiscussion(local()).after ||
          copy.textSha256 !== hash(m.text) ||
          m.deleted ||
          !m.noSync
        )
          throw incompatible('forum-bound message recovery requires the original delivery audience');
        this.board.checkDiscussionEntry(local(), copy.entry);
      }
      if (e.type.startsWith('task.') && e.type !== 'task.created' && local().review) {
        const managed = this.historyThrough !== null && row.idx <= this.historyThrough && this.replyTicket;
        if (!managed || (e.type === 'task.completed' && !isDeepStrictEqual(reviewed(), local().review)))
          throw incompatible('pending review requires a matching independent review receipt');
      }
      if (m.links?.length || m.schedule || (!publicReaction && m.blocks?.length) || m.origin || m.from)
        throw incompatible('message evidence needs its original schema, schedule or external copy');
      switch (e.type) {
        case 'message.posted': {
          if (!m.noSync) throw incompatible('a message is eligible for external sync');
          let entry: number;
          if (managedReply) {
            entry = recoverManagedReply(
              this.store,
              this.source.forum,
              this.replyTicket!,
              this.nativeOrigin,
              actor,
              local(),
              row,
              m,
              add,
              () => nativeReplyTip(this.store, this.source.forum, local(), {
                journal: this.journal,
                root: m.re!,
                before: row.idx,
                entryOf: (native) => {
                  const original = this.messages.get(native);
                  return original?.root === root ? original.entry : undefined;
                }
              }).condition
            );
            this.board.activity.posted(local(), entry, entry, actor, m.text);
          } else if (publication) {
            const parent = m.replyTo ? this.publishedCopies.get(m.replyTo) : undefined;
            if (
              !m.re ||
              (parent &&
                (parent.task !== root || parent.post !== publication.post || parent.adoption !== publication.adoption))
            )
              throw incompatible('native publication reply target differs');
            entry = recoverPublishedReply(
              this.store,
              this.board,
              local(),
              this.nativeOrigin,
              publication,
              m,
              row.event_id,
              actor,
              at,
              parent?.message
            );
            first = last = entry;
            this.publishedCopies.set(m.id, { ...publication, entry, textSha256: hash(m.text) });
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
          if (!isDeepStrictEqual(attachments, m.attachments ?? []))
            throw incompatible('the journal and message disagree on attachments');
          linkRecoveredFiles(this.store.db, this.source.forum, this.nativeOrigin, root, m.id, entry, attachments);
          this.messages.set(m.id, { entry, root });
          if (!managedReply && Object.keys(e.payload.labels).length)
            add({ type: 'message.labeled', entry, changes: planLabels(e.payload.labels) });
          break;
        }
        case 'message.edited':
        case 'message.deleted':
          if (!m.re) throw incompatible('editing or deleting a task root requires a matching legacy root revision');
          const original = target();
          if (authorCorrection) {
            recoverAuthorCorrection(
              this.store,
              this.board,
              this.journal,
              this.source.forum,
              this.replyTicket!,
              this.nativeOrigin,
              local(),
              actor,
              row,
              m,
              add
            );
            break;
          }
          if (managedEdit) {
            recoveredDiscordEdit(
              this.store,
              this.board,
              this.source.forum,
              this.replyTicket!,
              this.nativeOrigin,
              local(),
              row,
              actor,
              m,
              add
            );
            break;
          }
          if ('discordObservation' in JSON.parse(row.payload) || 'attachments' in JSON.parse(row.payload))
            throw incompatible('an attachment revision requires its recorded Discord observation');
          if (edit) {
            if (!copy) throw incompatible('missing original recipient of a correction');
            first = last = recoverPublishedEdit(
              this.store,
              this.board,
              local(),
              this.nativeOrigin,
              edit,
              m,
              row,
              actor,
              original
            );
            this.edits.delete(row.idx);
            if (edit.after) copy.textSha256 = hash(m.text);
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
            this.store.db
              .query('UPDATE board_native_file_links SET live=0 WHERE forum=? AND authority=? AND message=?')
              .run(this.source.forum, this.nativeOrigin, m.id);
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
          const binding = this.newCards.get(map.source),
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
            const assignee = this.actor(e.payload.for);
            if (
              (assignee.startsWith('agent:') && !binding) ||
              this.board.resolveAssignee(local().owner, assignee) !== assignee
            )
              throw incompatible('a new assignment needs a verified delegation');
            add({
              type: 'task.assigned',
              assignee,
              scope:
                assignee.startsWith('agent:') && binding
                  ? { task: map.source, channel: binding.channel, recordAfter: binding.boundary }
                  : undefined
            });
          }
          if (m.task.state === 'ready') add({ type: 'task.ready' });
          if (binding) {
            this.store.db
              .query('INSERT INTO outbox(key,channel,message,payload,pending) VALUES(?,?,?,?,0)')
              .run(
                'board:' + this.source.forum + ':' + map.source + ':' + binding.channel,
                binding.channel,
                binding.message,
                binding.payload
              );
            this.newCards.delete(map.source);
          }
          break;
        }
        case 'task.ready':
        case 'task.expired':
        case 'task.released':
          add({ type: e.type });
          break;
        case 'task.claimed': {
          const epoch = map.sourceEpoch + e.payload.epoch - map.upstreamEpoch;
          if (epoch !== local().epoch + 1) throw incompatible('native claim epoch is discontinuous');
          // No imported live claim is ever publishable. A historical holder cannot reuse its credential.
          add({ type: e.type, proof: 'retired-native-claim', epoch, until: Date.parse(e.payload.until) });
          break;
        }
        case 'task.renewed':
          add({ type: e.type, until: Date.parse(e.payload.until) });
          break;
        case 'task.assigned': {
          const assignee = e.payload.for ? this.actor(e.payload.for) : null;
          const prior = local();
          if (this.history && this.historyThrough !== null && row.idx <= this.historyThrough) {
            const ticket = writerHandoff(this.store.db, this.source.forum)?.ticket;
            const request = this.store.db
              .query<
                { actor: string; digest: string; command: string; response: string },
                [string, string, string]
              >("SELECT actor,digest,command,response FROM board_managed_requests WHERE forum=? AND ticket=? AND event=? AND json_extract(command,'$.action')='assign'")
              .get(this.source.forum, ticket!, row.event_id);
            if (
              !request ||
              request.actor !== actor ||
              prior.owner !== actor ||
              hash(request.command) !== request.digest
            )
              throw incompatible('the assignment has no verified owner request');
            const command = JSON.parse(request.command),
              response = JSON.parse(request.response);
            const fact = this.board.assignment(prior, command.assignee);
            if (
              command.id !== map.source ||
              fact.assignee !== assignee ||
              (command.expectedRevision !== undefined &&
                command.expectedRevision !== (prior.assignmentRevision ?? 0)) ||
              response.id !== map.source ||
              (response.assignee ?? null) !== assignee ||
              !isDeepStrictEqual(fact.scope, response.assignmentScope)
            )
              throw incompatible('the assignment receipt differs from its delegation');
            if (add(fact) !== response.assignmentRevision)
              throw incompatible('the assignment version differs from its history');
            break;
          }
          if (assignee && this.board.resolveAssignee(local().owner, assignee) !== assignee)
            throw incompatible('assignee ownership cannot be verified');
          if ((local().assignmentScope || assignee?.startsWith('agent:')) && assignee !== local().assignee)
            throw incompatible('changing a scoped assignment requires its delegation record');
          add({ type: e.type, assignee, scope: local().assignmentScope });
          break;
        }
        case 'task.needs_changed':
        case 'task.unblocked':
        case 'task.reopened': {
          const state = m.task?.state;
          if (state !== 'waiting' && state !== 'ready' && !(e.type === 'task.needs_changed' && state === 'blocked'))
            throw incompatible('unexpected native dependency state');
          if (e.type === 'task.needs_changed') add({ type: e.type, needs: refs(e.payload.needs), state });
          else add({ type: e.type, state: state as 'ready' | 'waiting' });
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
          throw incompatible('unsupported native event ' + e.type + ' at ' + row.idx);
      }
      this.changedRoots.add(root);
      if (!publicReaction && !m.re && local().channel) this.changedCards.add(root);
    }
    const payload = JSON.parse(row.payload);
    if (row.event_type === 'task.claimed') delete payload.token;
    this.store.db
      .query('INSERT INTO board_native_task_receipts VALUES(?,?,?,?,?,?,?,?,?,?,?)')
      .run(
        this.source.forum,
        this.nativeOrigin,
        row.idx,
        row.event_id,
        row.event_type,
        root,
        first,
        last,
        row.created_at,
        row.cause,
        JSON.stringify(payload)
      );
  }
  verify(m: MessageView) {
    const map = this.ref(m.id),
      task = this.board.get(map.source),
      t = m.task;
    if (!t || m.deleted || m.channel !== 'tasks/' + this.source.forum || m.re || !m.noSync)
      throw incompatible('a native root is missing or has an unsupported audience');
    if (t.claim || task.state === 'claimed') throw incompatible('drain active native claims before recovery');
    const labels = { ...m.labels };
    delete labels['board.task'];
    if (
      task.text !== m.text ||
      this.actor(t.owner) !== task.owner ||
      task.state !== t.state ||
      task.epoch !== map.sourceEpoch + t.epoch - map.upstreamEpoch ||
      (t.for ? this.actor(t.for) : null) !== (task.assignee ?? null) ||
      !isDeepStrictEqual(task.labels ?? {}, labels) ||
      !isDeepStrictEqual([...task.needs].sort(), t.needs.map((n) => this.ref(n).source).sort()) ||
      (t.result ?? (t.state === 'completed' ? '' : null)) !== task.result ||
      t.reason !== (task.reason ?? null) ||
      (t.blocked?.reason ?? null) !== (task.question ?? null) ||
      (t.blocked?.kind ?? null) !== (task.state === 'blocked' ? (task.holdKind ?? null) : null)
    )
      throw incompatible('cold native read-back differs from recovered task ' + task.id);
  }
  restoreGrantsAt(position: number) {
    const grants = this.grantChanges.get(position);
    if (!grants) return;
    for (const receipt of grants) {
      const command = JSON.parse(receipt.command),
        result = JSON.parse(receipt.response);
      const prior = this.board.get(command.id),
        fact = this.board.assignment(prior, command.assignee);
      const seq = result.assignmentRevision;
      const row = this.store.db
        .query<
          { seq: number; root: string; actor: string; at: number; fact: string },
          [string, number]
        >('SELECT seq,root,actor,at,fact FROM board_events WHERE forum=? AND seq=?')
        .get(this.history!, seq);
      if (
        !row ||
        row.root !== prior.id ||
        row.actor !== prior.owner ||
        receipt.actor !== prior.owner ||
        receipt.event !== 'discord-scope:' + seq ||
        hash(receipt.command) !== receipt.digest ||
        command.action !== 'assign' ||
        !fact.scope ||
        !prior.assignee ||
        prior.assignee !== fact.assignee ||
        ['failed', 'completed', 'canceled'].includes(prior.state) ||
        (command.expectedRevision !== undefined && command.expectedRevision !== (prior.assignmentRevision ?? 0)) ||
        result.id !== prior.id ||
        result.assignee !== prior.assignee ||
        isDeepStrictEqual(prior.assignmentScope, fact.scope) ||
        !isDeepStrictEqual(fact.scope, result.assignmentScope) ||
        !isDeepStrictEqual(JSON.parse(row.fact), fact)
      )
        throw incompatible('the changed Discord assignment scope differs from its original post or owner request');
      this.store.db
        .query('UPDATE board_events SET forum=? WHERE forum=? AND seq=?')
        .run(this.source.forum, this.history!, seq);
      this.board.restoreFact(prior.id, prior.owner, row.at, fact, row);
      this.changedRoots.add(prior.id);
      if (prior.channel) this.changedCards.add(prior.id);
    }
    this.grantChanges.delete(position);
  }
  finish() {
    if (this.grantChanges.size) throw incompatible('a Discord assignment scope has no journal boundary');
    if (this.newCards.size) throw incompatible('a confirmed Discord creation is absent from the native journal');
    if (this.history && this.store.db.query('SELECT 1 FROM board_events WHERE forum=? LIMIT 1').get(this.history))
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
  mappings: Mapping[],
  anchor: string,
  fork: string,
  discussion?: Discussion,
  receiptFile?: string
) {
  const open = (dir: string) => new Database(join(dir, 'local.db'), { readonly: true, strict: true });
  const parked = open(anchor);
  let raw: Database | undefined, native: Authority | undefined;
  try {
    if (!discussion && (await uploadIds(anchor)).length)
      throw incompatible('the parked format-2 stage contained unexpected uploads');
    raw = open(fork);
    const transferred = store.db.query<{ticket:string},[string]>("SELECT json_extract(value,'$.ticket') AS ticket FROM meta WHERE key=?").get('board-source-handoff:'+source.forum);
    const verifyClock=transferred ? auxiliaryVerifier(store.db,source.forum,transferred.ticket) : undefined;
    const range = inspectLog(parked, raw,verifyClock);
    native = await openBoardAuthority(fork);
    const owner = source.tasks.values().next().value!.owner;
    const publications = await readPublicationExport(receiptFile, store, source.forum, range.nativeOrigin);
    const confirmedPublications = publications.size;
    const confirmedEdits = Array.from(publications.values()).reduce((n, c) => n + (c.edits?.length ?? 0), 0);
    const publicationDigest = confirmedEdits ? hash(JSON.stringify([...publications.values()])) : null;
    const projection = new ReverseProjection(store, source, range.nativeOrigin, raw, mappings, discussion, publications,
      transferred ? historyPartition(source.forum,transferred.ticket) : undefined);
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
        store.db
          .query('INSERT INTO board_native_discussion_copies VALUES(?,?,?,?,?,?,?,?,?,?)')
          .run(
            source.forum,
            range.nativeOrigin,
            c.native,
            c.task,
            c.entry,
            c.revision,
            c.post,
            c.message,
            c.boundary,
            c.direction
          );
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
    const select = raw.prepare<NativeRow, [string, number, number]>(
      'SELECT idx,event_type,payload,event_id,created_at,cause FROM a2_events WHERE session_id=? AND idx>? AND idx<=? ORDER BY idx'
    );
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
          for (const row of select.iterate(log, after, end)) {
            projection.apply(row, events.get(row.idx));
            projection.restoreGrantsAt(row.idx);
            events.delete(row.idx);
          }
          if (events.size) throw incompatible('a public event is missing from the native journal');
        })
        .immediate();
      after = end;
    }
    const remaining = new Set(projection.mappings.keys()),
      query = new URLSearchParams({ channel, state: 'all', limit: '100' });
    for (;;) {
      const page = await readNative<{ tasks: { message: MessageView }[]; cursor: string }>(
        native,
        owner,
        '/tasks?' + query
      );
      if (!page.tasks.length) break;
      for (const { message } of page.tasks) {
        if (!remaining.delete(message.id)) throw incompatible('native task listing differs from recorded roots');
        projection.verify(message);
      }
      if (!page.cursor || page.cursor === query.get('after')) throw incompatible('native task listing did not advance');
      query.set('after', page.cursor);
    }
    if (remaining.size) throw incompatible('a recorded root is missing from the native task listing');
    await native.close();
    native = undefined;
    if (!isDeepStrictEqual(inspectLog(parked, raw,verifyClock), range))
      throw incompatible('native state changed while the recovery copy was open');
    store.db
      .transaction(() => {
        projection.finish();
        if (transferred && store.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='board_managed_views'").get()) {
          for (const row of store.db.query<{id:string},[string,string]>("SELECT id FROM board_managed_views WHERE forum=? AND ticket=? AND json_extract(view,'$.channel') IS NOT NULL").iterate(source.forum,transferred.ticket))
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
    try {
      await native?.close();
    } finally {
      raw?.close();
      parked.close();
    }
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
  const inputs = await Promise.all([backup, stage, changed].map((p) => realpath(p)));
  const [sourceDir, stageDir, changedDir] = inputs as [string, string, string];
  const original = await realpath(join(stageDir, 'upstream'));
  if (original === changedDir) throw Error('Supply the separate native writer snapshot and its parked original stage.');
  let existing = resolve(output);
  while (!(await present(existing))) existing = dirname(existing);
  const parent = resolve(await realpath(existing), relative(existing, resolve(output)));
  if (inputs.some((p) => parent === p || parent.startsWith(p + sep)))
    throw Error('Put recovery output outside the input snapshots.');
  await mkdir(parent, { recursive: true, mode: 0o700 });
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
    const baseDigest = hash(
      JSON.stringify([await fileDigest(dbPath), (await present(wal)) ? await fileDigest(wal) : null])
    );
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
      const native = await openBoardAuthority(anchor);
      let mappings, discussion: Discussion | undefined;
      try {
        mappings = await verifyTasks(native, source);
        if (manifest.format === 3)
          discussion = await stageDiscussion(
            store.db,
            discussionPlan(store.db, source, manifest.discussion),
            source,
            mappings,
            native,
            anchor,
            false
          );
      } finally {
        await native.close();
      }
      if (!isDeepStrictEqual(manifest, stageReport(source, mappings, nativeCheckpoint(anchor), discussion)))
        throw incompatible('the parked mappings or checkpoint changed');
      const handoff = writerHandoff(store.db, manifest.forum);
      if (handoff?.state === 'native') throw incompatible('seal the managed task writer before reverse migration');
      if (handoff?.state === 'parked' || handoff?.state === 'sealed') {
        if (handoff.sourceDigest !== source.sourceDigest || handoff.nativeDigest !== manifest.nativeHistory.sha256)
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
      const restored = await replay(store, source, mappings, anchor, fork, discussion, receiptFile);
      report = { format: 3, forum: source.forum, baseDigest, sourceDigest: source.sourceDigest, ...restored };
      store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } finally {
      store.close();
    }
    await rm(work, { recursive: true });
    const registrySha256 = await fileDigest(dbPath);
    const directory = join(parent, 'recovered-tasks-' + report.forum + '-' + hash(JSON.stringify(report)));
    await writeFile(join(build, 'recovery.json'), JSON.stringify({ ...report, registrySha256 }, null, 2) + '\n', {
      mode: 0o600,
      flag: 'wx'
    });
    try {
      if (!(await present(directory))) {
        await rename(build, directory);
        return { ...report, directory, registrySha256, reused: false };
      }
    } catch (e) {
      if (!['EEXIST', 'ENOTEMPTY'].includes((e as NodeJS.ErrnoException).code ?? '')) throw e;
    }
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
