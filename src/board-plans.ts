import { dependencyOrder } from './task-dependencies.js';
import { sha256Hex, sha256Json } from './digest.js';
import { setImmediate as yieldToWorkers } from 'node:timers/promises';
import { planLabels } from './board-labels.js';
import type { BoardService } from './board-service.js';
import type { Store } from './store.js';

export const planBytes = 2 * 1024 * 1024;
const batchSize = 100;
type Step = ReturnType<typeof parsePlan>['steps'][number];
type SavedStep = { position: number; spec: string; id: string };
type Origin = { task: string; channel: string; recordAfter: string };
type Draft = { actor: string; origin: string; document: string; expires: number };
type Plan = ReturnType<typeof parsePlan>;
type PreviewRequest = { actor: string; name: string; origin: Origin; document: unknown; replace: boolean };
type PlanRun = {
  actor: string; name: string; draft: [] | [origin: Origin, version: string]; plan: Plan; specs: string[]; digest: string;
  ids: Map<number, string>; lastRow: number; next: number;
};
const stepFields = { text: true, key: true, needs: true, for: true, labels: true };
const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
function isPlanRow(value: unknown): value is Partial<Record<keyof typeof stepFields, unknown>> {
  return isRecord(value) && Object.keys(value).every(key => Object.hasOwn(stepFields, key));
}
type Need = { key: string } | { id: string };
const nonblank = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.length <= max && /\S/.test(value);
const draftVersion = (document: string) => sha256Hex(document).slice(0, 24);
function known<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('The plan refers to a task it did not define');
  return value;
}

function boundElsewhere(actor: string, binding: string, previous: Draft | null, manifest: { origin: string | null } | null) {
  return (previous !== null && (previous.actor !== actor || previous.origin !== binding)) ||
    (manifest !== null && manifest.origin !== binding);
}

function parseStep(spec: string): Step {
  return JSON.parse(spec);
}

function parsePlan(document: unknown) {
  if (!Array.isArray(document) || !document.length) throw new Error('Supply a nonempty JSON array of tasks');
  const positions = new Map<string, number>();
  const rows = Array.from(document, (row: unknown, at) => {
    if (!isPlanRow(row))
      {throw new Error(`Task ${at + 1} has unsupported fields. Use text, key, needs, for and labels.`);}
    const key = row.key;
    if (key !== undefined) {
      if (!nonblank(key, 100) || positions.has(key)) throw new Error(`Task ${at + 1} needs a unique nonempty key (at most 100 characters)`);
      positions.set(key, at);
    }
    return { row, key };
  });
  const steps = rows.map(({ row, key }, at) => {
    const { text, for: owner, labels } = row;
    if (!nonblank(text, 2000)) throw new Error(`Task ${at + 1} needs 1–2000 characters of instructions`);
    const refs = row.needs === undefined ? [] : row.needs;
    if (!Array.isArray(refs) || refs.length > 20) throw new Error(`Task ${at + 1} accepts up to 20 prerequisites`);
    const needs = refs.map((ref: unknown): Need => {
      if (typeof ref === 'string') ref = positions.has(ref) ? { key: ref } : { id: ref };
      if (isRecord(ref) && Object.keys(ref).length === 1) {
        if (typeof ref.key === 'string' && positions.has(ref.key)) return { key: ref.key };
        if (nonblank(ref.id, 100)) return { id: ref.id };
      }
      throw new Error(`Task ${at + 1} has an unknown prerequisite key or invalid ID`);
    });
    if (owner !== undefined && (typeof owner !== 'string' || !owner || owner.length > 120)) throw new Error(`Task ${at + 1} needs a valid assignee`);
    return { key, text: text.trim(), needs, for: owner, labels: labels === undefined ? undefined : planLabels(labels) };
  });
  const order = dependencyOrder(steps.entries(),
    step => step.needs.flatMap(need => 'key' in need ? [known(positions.get(need.key))] : []),
    'The plan contains a dependency cycle');
  return { steps, order, positions };
}

export class BoardPlans {
  constructor(private readonly store: Store, private readonly board: BoardService) {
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
      position:row.position + 1, key:parseStep(row.spec).key, id:row.id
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
      {throw new Error('The original plan post is no longer recording');}
  }
  preview(actor: string, name: string, origin: Origin, document: unknown) {
    return this.savePreview({ actor, name, origin, document, replace: false });
  }
  replacePreview(actor: string, name: string, origin: Origin, document: unknown) {
    return this.savePreview({ actor, name, origin, document, replace: true });
  }
  private checkPrerequisites(plan: Plan) {
    const needed = plan.steps.flatMap(step => step.needs.flatMap(need => 'id' in need ? [need.id] : []));
    for (const id of needed) {
      if (this.board.tasks.get(id).state === 'canceled') throw new Error('A canceled task cannot be a new prerequisite');
    }
  }
  private checkPreviewOwner({ actor, name, origin, replace }: PreviewRequest, text: string) {
    const previous = this.store.db.query<Draft,[string,string]>('SELECT actor,origin,document,expires FROM board_plan_drafts WHERE forum=? AND name=?').get(this.forum,name);
    const manifest = this.manifest(actor,name);
    const binding = JSON.stringify(origin);
    if ((replace && !previous && !manifest) || boundElsewhere(actor, binding, previous, manifest))
      {throw new Error('No plan preview with this key belongs to you in this post');}
    if (previous && previous.document !== text && !replace) throw new Error('This preview is for a different plan');
    return manifest;
  }
  private savePreview(request: PreviewRequest) {
    const { actor, name, origin, document } = request;
    this.verifyOrigin(origin);
    const plan = parsePlan(document);
    for (const step of plan.steps) if (step.for) this.board.tasks.resolveAssignee(actor,step.for);
    const text = JSON.stringify(plan.steps);
    if (Buffer.byteLength(text) > planBytes) throw new Error('Plan exceeds 2 MiB');
    this.checkPrerequisites(plan);
    const manifest = this.checkPreviewOwner(request, text);
    if (manifest) {
      const specs = plan.steps.map(step => JSON.stringify(step));
      if (manifest.digest && manifest.digest !== sha256Json(specs)) throw new Error('This completed plan has different contents');
      if (this.saved(actor,name).some(row => row.spec !== specs[row.position])) throw new Error('Previously committed plan tasks cannot change');
    }
    this.store.db.query('DELETE FROM board_plan_drafts WHERE forum=? AND expires<?').run(this.forum,Date.now());
    this.store.db.query(`INSERT INTO board_plan_drafts VALUES (?,?,?,?,?,?)
      ON CONFLICT(forum,name) DO UPDATE SET document=excluded.document,expires=excluded.expires`)
      .run(this.forum,name,actor,JSON.stringify(origin),text,Date.now()+24*60*60_000);
    return { steps: plan.steps, version: draftVersion(text) };
  }
  private draft(actor: string, name: string, channel: string, version: string) {
    const draft = this.store.db.query<Draft,[string,string,string]>('SELECT actor,origin,document,expires FROM board_plan_drafts WHERE forum=? AND actor=? AND name=?')
      .get(this.forum,actor,name);
    if (!draft || draft.expires < Date.now()) throw new Error('This plan preview is unavailable. Open a new preview.');
    const origin: Origin = JSON.parse(draft.origin);
    if (origin.channel !== channel) throw new Error('This preview belongs to another post');
    this.verifyOrigin(origin);
    if (draftVersion(draft.document) !== version) throw new Error('This plan preview is out of date');
    return { origin, document: draft.document };
  }
  applyDraft(actor: string, name: string, channel: string, version: string) {
    const draft = this.draft(actor, name, channel, version);
    return this.apply(actor, name, JSON.parse(draft.document), draft.origin, version);
  }
  async apply(actor: string, name: string, document: unknown, ...draft: [] | [origin: Origin, version: string]) {
    if (!name || name.length > 150) throw new Error('Supply a plan key of 1–150 characters');
    const plan = parsePlan(document);
    const specs = plan.steps.map(step => JSON.stringify(step));
    const run: PlanRun = { actor, name, draft, plan, specs, digest: sha256Json(specs), ids: new Map(), lastRow: 0, next: 0 };
    for (;;) {
      let done: boolean;
      try {
        const [origin] = draft;
        if (origin && !await this.board.postAccess(actor.slice('discord:'.length),origin.channel,'write'))
          {throw new Error('You no longer have permission to apply this plan in its original post');}
        this.board.checkOpen();
        done = this.board.transaction(() => this.applyBatch(run));
      } catch (error) {
        const committed = this.saved(actor,name).length;
        if (!committed) throw error;
        throw new Error(`${error instanceof Error ? error.message : String(error)}. ${committed} tasks already committed under plan ${name}.`, { cause: error });
      }
      if (done) return this.receipt(actor,name);
      await yieldToWorkers();
    }
  }
  // Another client may have committed a batch while this one yielded to workers.
  private adoptCommitted(run: PlanRun) {
    const rows = this.store.db.query<SavedStep & {rowid:number},[string,string,string,number]>(
      'SELECT rowid,position,spec,id FROM board_plan_items WHERE forum=? AND actor=? AND name=? AND rowid>? ORDER BY rowid')
      .all(this.forum,run.actor,run.name,run.lastRow);
    for (const row of rows) {
      if (row.spec !== run.specs[row.position]) throw new Error('Previously committed plan tasks cannot change');
      run.ids.set(row.position,row.id);
      run.lastRow = row.rowid;
    }
  }
  private createStep(run: PlanRun, at: number) {
    const { actor, name, plan, ids } = run;
    const [origin] = run.draft;
    const step = known(plan.steps[at]);
    const needs = step.needs.map(n => 'id' in n ? n.id : known(ids.get(known(plan.positions.get(n.key)))));
    const id = this.board.tasks.createPlanTask(actor, { text: step.text, needs, assignee: step.for, origin, labels: step.labels });
    const inserted = this.store.db.query('INSERT INTO board_plan_items VALUES (?,?,?,?,?,?)').run(this.forum,actor,name,at,known(run.specs[at]),id);
    run.lastRow = Number(inserted.lastInsertRowid);
    ids.set(at,id);
  }
  private createBatch(run: PlanRun) {
    let created = 0;
    while (run.next < run.plan.order.length && created < batchSize) {
      const at = known(run.plan.order[run.next++]);
      if (run.ids.has(at)) continue;
      this.createStep(run, at);
      created++;
    }
  }
  private applyBatch(run: PlanRun) {
    const { actor, name, draft, plan, ids } = run;
    const [origin] = draft;
    if (draft.length) this.draft(actor, name, draft[0].channel, draft[1]);
    const manifest = this.manifest(actor,name);
    if (manifest?.digest) {
      if (manifest.digest !== run.digest) throw new Error('This completed plan has different contents');
      return true;
    }
    this.adoptCommitted(run);
    if (!manifest) this.store.db.query('INSERT INTO board_plans VALUES (?,?,?,NULL,?)').run(this.forum,actor,name,origin ? JSON.stringify(origin) : null);
    this.createBatch(run);
    if (ids.size < plan.steps.length) return false;
    this.store.db.query('UPDATE board_plans SET digest=? WHERE forum=? AND actor=? AND name=?').run(run.digest,this.forum,actor,name);
    if (origin) this.postSummary(run, origin);
    return true;
  }
  private postSummary({ actor, name, ids }: PlanRun, origin: Origin) {
    const count = ids.size;
    const message = `Applied plan ${name} · ${count} task${count === 1 ? '' : 's'} owned by ${actor}. Use /diswarm task plan-status with this key for the task IDs.`;
    this.board.post({ actor,request: 'plan-summary-'+sha256Hex(name),input: { plan:name },id: origin.task,entry: { text:message },files: [],source: { owner:actor.slice('discord:'.length),recordAfter:origin.recordAfter } });
  }
}
