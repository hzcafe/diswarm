import { createHash } from 'node:crypto';
import { setImmediate as yieldToWorkers } from 'node:timers/promises';
import { planLabels, type Labels } from './board-labels.js';
import type { BoardService } from './board-service.js';
import type { Store } from './store.js';

export const planBytes = 2 * 1024 * 1024;
const batchSize = 100;
type Need = { key: string } | { id: string };
type Step = { key?: string; text: string; for?: string; needs: Need[]; labels?: Labels };
interface Plan { steps: Step[]; order: number[]; positions: Map<string, number> }
type SavedStep = { position: number; spec: string; id: string };
type Origin = { task: string; channel: string; recordAfter: string };
type Draft = { actor: string; origin: string; document: string; expires: number };
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const object = (raw: unknown): raw is Record<string, unknown> => !!raw && typeof raw === 'object' && !Array.isArray(raw);

function parsePlan(document: unknown): Plan {
  if (!Array.isArray(document) || !document.length) throw new Error('Supply a nonempty JSON array of tasks');
  const positions = new Map<string, number>();
  for (const [at, row] of document.entries()) {
    if (!object(row) || Object.keys(row).some(k => !['text','key','needs','for','labels'].includes(k)))
      throw new Error(`Task ${at + 1} has unsupported fields. Use text, key, needs, for and labels.`);
    if (row.key === undefined) continue;
    if (typeof row.key !== 'string' || !row.key.trim() || row.key.length > 100 || positions.has(row.key))
      throw new Error(`Task ${at + 1} needs a unique nonempty key (at most 100 characters)`);
    positions.set(row.key, at);
  }
  const steps: Step[] = document.map((row, at) => {
    if (typeof row.text !== 'string' || !row.text.trim() || row.text.length > 2000) throw new Error(`Task ${at+1} needs 1–2000 characters of instructions`);
    const refs: unknown = row.needs === undefined ? [] : row.needs;
    if (!Array.isArray(refs) || refs.length > 20) throw new Error(`Task ${at+1} accepts up to 20 prerequisites`);
    const needs = refs.map((ref): Need => {
      if (typeof ref === 'string') ref = positions.has(ref) ? { key: ref } : { id: ref };
      if (object(ref) && Object.keys(ref).length === 1) {
        if (typeof ref.key === 'string' && positions.has(ref.key)) return { key: ref.key };
        if (typeof ref.id === 'string' && ref.id.trim() && ref.id.length <= 100) return { id: ref.id };
      }
      throw new Error(`Task ${at+1} has an unknown prerequisite key or invalid ID`);
    });
    if (row.for !== undefined && (typeof row.for !== 'string' || !row.for || row.for.length > 120))
      throw new Error(`Task ${at+1} needs a valid assignee`);
    return { key: row.key, text: row.text.trim(), needs, for:row.for, labels:row.labels === undefined ? undefined : planLabels(row.labels) };
  });
  // Keep the supplied order among initially ready tasks and avoid recursion on long chains.
  const incoming = steps.map(() => 0);
  const dependents = steps.map((): number[] => []);
  for (const [at, step] of steps.entries()) {
    for (const need of step.needs) if ('key' in need) {
      dependents[positions.get(need.key)!]!.push(at);
      incoming[at] = incoming[at]! + 1;
    }
  }
  const order = steps.flatMap((_, i) => incoming[i] === 0 ? [i] : []);
  for (const at of order) for (const next of dependents[at]!) {
    incoming[next] = incoming[next]! - 1;
    if (incoming[next] === 0) order.push(next);
  }
  if (order.length !== steps.length) throw new Error('The plan contains a dependency cycle');
  return { steps, order, positions };
}

export class BoardPlans {
  constructor(private store: Store, private board: BoardService) {
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS board_plans (forum TEXT, actor TEXT, name TEXT, digest TEXT, origin TEXT, PRIMARY KEY(forum,actor,name));
      CREATE TABLE IF NOT EXISTS board_plan_items (forum TEXT, actor TEXT, name TEXT, position INTEGER, spec TEXT NOT NULL, id TEXT NOT NULL,
        PRIMARY KEY(forum,actor,name,position));
      CREATE INDEX IF NOT EXISTS board_plan_scope ON board_plan_items(forum,actor,name);
      CREATE TABLE IF NOT EXISTS board_plan_drafts (forum TEXT, name TEXT, actor TEXT NOT NULL, origin TEXT NOT NULL, document TEXT NOT NULL, expires INTEGER NOT NULL,
        PRIMARY KEY(forum,name));
    `);
  }
  private get forum() { return this.board.tasks.forum; }
  private saved(actor: string, name: string) {
    return this.store.db.query<SavedStep,[string,string,string]>('SELECT position,spec,id FROM board_plan_items WHERE forum=? AND actor=? AND name=? ORDER BY position')
      .all(this.forum,actor,name);
  }
  private manifest(actor: string, name: string) {
    return this.store.db.query<{digest:string|null;origin:string|null},[string,string,string]>('SELECT digest,origin FROM board_plans WHERE forum=? AND actor=? AND name=?').get(this.forum,actor,name);
  }
  receipt(actor: string, name: string) {
    const status = this.manifest(actor,name);
    if (!status) throw new Error('No plan receipt for this actor and key');
    return { name, complete: Boolean(status.digest), tasks: this.saved(actor,name).map(row => ({
      position:row.position + 1, key:(JSON.parse(row.spec) as Step).key, id:row.id
    })) };
  }
  receiptInPost(name: string, channel: string) {
    const row = this.store.db.query<{actor:string; origin:string},[string,string,string]>(
      "SELECT actor,origin FROM board_plans WHERE forum=? AND name=? AND json_extract(origin,'$.channel')=?").get(this.forum,name,channel);
    if (!row) throw new Error('No published plan with this key in this post');
    this.verifyOrigin(JSON.parse(row.origin));
    return { owner: row.actor, ...this.receipt(row.actor,name) };
  }
  private verifyOrigin(origin: Origin) {
    if (this.board.tasks.inThread(origin.channel)?.id !== origin.task || this.board.tasks.get(origin.task).recordAfter !== origin.recordAfter)
      throw new Error('The original plan post is no longer recording');
  }
  preview(actor: string, name: string, origin: Origin, document: unknown, replace = false) {
    this.verifyOrigin(origin);
    const plan = parsePlan(document);
    for (const step of plan.steps) if (step.for) this.board.tasks.resolveAssignee(actor,step.for);
    const text = JSON.stringify(plan.steps);
    if (Buffer.byteLength(text) > planBytes) throw new Error('Plan exceeds 2 MiB');
    for (const step of plan.steps) for (const need of step.needs) if ('id' in need) {
      const t = this.board.tasks.get(need.id);
      if (t.state === 'canceled') throw new Error('A canceled task cannot be a new prerequisite');
    }
    const previous = this.store.db.query<Draft,[string,string]>('SELECT actor,origin,document,expires FROM board_plan_drafts WHERE forum=? AND name=?').get(this.forum,name);
    const manifest = this.manifest(actor,name);
    const binding = JSON.stringify(origin);
    if ((replace && !previous && !manifest) || (previous && (previous.actor !== actor || previous.origin !== binding)) ||
        (manifest && manifest.origin !== binding)) throw new Error('No plan preview with this key belongs to you in this post');
    if (previous && previous.document !== text && !replace) throw new Error('This preview is for a different plan');
    if (manifest) {
      const specs = plan.steps.map(step => JSON.stringify(step));
      if (manifest.digest && manifest.digest !== hash(JSON.stringify(specs))) throw new Error('This completed plan has different contents');
      if (this.saved(actor,name).some(row => row.spec !== specs[row.position])) throw new Error('Previously committed plan tasks cannot change');
    }
    this.store.db.query('DELETE FROM board_plan_drafts WHERE forum=? AND expires<?').run(this.forum,Date.now());
    this.store.db.query(`INSERT INTO board_plan_drafts VALUES (?,?,?,?,?,?)
      ON CONFLICT(forum,name) DO UPDATE SET document=excluded.document,expires=excluded.expires`)
      .run(this.forum,name,actor,binding,text,Date.now()+24*60*60_000);
    return { steps:plan.steps, version:hash(text).slice(0,24) };
  }
  private draft(actor: string, name: string, channel: string) {
    const draft = this.store.db.query<Draft,[string,string,string]>('SELECT actor,origin,document,expires FROM board_plan_drafts WHERE forum=? AND actor=? AND name=?')
      .get(this.forum,actor,name);
    if (!draft || draft.expires < Date.now()) throw new Error('This plan preview is unavailable. Open a new preview.');
    const origin: Origin = JSON.parse(draft.origin);
    if (origin.channel !== channel) throw new Error('This preview belongs to another post');
    this.verifyOrigin(origin);
    return draft;
  }
  applyDraft(actor: string, name: string, channel: string, version: string) {
    const draft = this.draft(actor,name,channel);
    if (hash(draft.document).slice(0,24) !== version) throw new Error('This plan preview is out of date');
    return this.apply(actor,name,JSON.parse(draft.document),JSON.parse(draft.origin),version);
  }
  async apply(actor: string, name: string, document: unknown, origin?: Origin, version?: string) {
    if (!name || name.length > 150) throw new Error('Supply a plan key of 1–150 characters');
    const plan = parsePlan(document);
    const specs = plan.steps.map(step => JSON.stringify(step));
    const digest = hash(JSON.stringify(specs));
    const ids = new Map<number,string>();
    let lastRow = 0;
    let next = 0;
    const newlyCommitted = this.store.db.query<SavedStep & {rowid:number},[string,string,string,number]>(
      'SELECT rowid,position,spec,id FROM board_plan_items WHERE forum=? AND actor=? AND name=? AND rowid>? ORDER BY rowid');
    for (;;) {
      let done: boolean;
      try {
        if (origin && !await this.board.postAccess(actor.slice('discord:'.length),origin.channel,'write'))
          throw new Error('You no longer have permission to apply this plan in its original post');
        this.board.checkOpen();
        done = this.board.transaction(() => {
          if (origin) {
            const draft = this.draft(actor,name,origin.channel);
            if (hash(draft.document).slice(0,24) !== version) throw new Error('This plan preview is out of date');
          }
          const manifest = this.manifest(actor,name);
          if (manifest?.digest) {
            if (manifest.digest !== digest) throw new Error('This completed plan has different contents');
            return true;
          }
          // Another client may have committed a batch while this one yielded to workers.
          for (const row of newlyCommitted.all(this.forum,actor,name,lastRow)) {
            if (row.spec !== specs[row.position]) throw new Error('Previously committed plan tasks cannot change');
            ids.set(row.position,row.id);
            lastRow = row.rowid;
          }
          if (!manifest) this.store.db.query('INSERT INTO board_plans VALUES (?,?,?,NULL,?)').run(this.forum,actor,name,origin ? JSON.stringify(origin) : null);
          let created = 0;
          while (next < plan.order.length && created < batchSize) {
            const at = plan.order[next++]!;
            if (ids.has(at)) continue;
            const step = plan.steps[at]!;
            const needs = step.needs.map(n => 'id' in n ? n.id : ids.get(plan.positions.get(n.key)!)!);
            const id = this.board.tasks.createPlanTask(actor,step.text,needs,step.for,origin,step.labels);
            const inserted = this.store.db.query('INSERT INTO board_plan_items VALUES (?,?,?,?,?,?)').run(this.forum,actor,name,at,specs[at]!,id);
            lastRow = Number(inserted.lastInsertRowid);
            created++;
            ids.set(at,id);
          }
          if (ids.size < plan.steps.length) return false;
          this.store.db.query('UPDATE board_plans SET digest=? WHERE forum=? AND actor=? AND name=?').run(digest,this.forum,actor,name);
          if (origin) {
            const count = ids.size;
            const message = `Applied plan ${name} · ${count} task${count === 1 ? '' : 's'} owned by ${actor}. Use /diswarm task plan-status with this key for the task IDs.`;
            this.board.post(actor,'plan-summary-'+hash(name),{ plan:name },origin.task,{ text:message },[],{ owner:actor.slice('discord:'.length),recordAfter:origin.recordAfter });
          }
          return true;
        });
      } catch (error) {
        const committed = this.saved(actor,name).length;
        if (!committed) throw error;
        throw new Error(`${error instanceof Error ? error.message : String(error)}. ${committed} tasks already committed under plan ${name}.`);
      }
      if (done) return this.receipt(actor,name);
      await yieldToWorkers();
    }
  }
}
