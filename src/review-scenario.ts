import { sha256Hex } from './digest.js';
import type { z } from 'zod';
import type { Database } from 'bun:sqlite';
import type { BoardService } from './board-service.js';
import type { Task } from './board.js';
import type { Run } from './swarm-runs.js';
import {
  acceptedFindings, acceptedReport, acceptedVerdicts,
  checkedFindings,
  checkedPriority,
  checkedReport,
  checkedVerdicts,
  InvalidReview,
  type TreeEntry
} from './review-evidence.js';
import {
  acceptSummary, endedBadly, evidenceEntries, expectedNeeds, invalid, reportText, storedFiles,
  type Area, type ReviewDocument, type ReviewSubmission, type Result, type Role, type Step, type VerifiedArea,
} from './review-scenario-parts.js';

type Seed = { files: TreeEntry[]; focus: string; request?: string; selection?: string };
type Gate = 'ready' | 'waiting' | 'lost';

export class ReviewScenario {
  constructor(
    private readonly db: Database,
    private readonly board: BoardService
  ) {
    db.exec(`CREATE TABLE IF NOT EXISTS board_review_runs(run TEXT PRIMARY KEY,root TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS board_review_areas(run TEXT NOT NULL,area INTEGER NOT NULL,focus TEXT NOT NULL,files TEXT NOT NULL,
        request TEXT,selection TEXT,PRIMARY KEY(run,area),UNIQUE(run,request));
      CREATE TABLE IF NOT EXISTS board_review_results(run TEXT NOT NULL,task TEXT NOT NULL,worker TEXT NOT NULL UNIQUE,
        thread TEXT NOT NULL UNIQUE,turn TEXT NOT NULL,epoch INTEGER NOT NULL,document TEXT NOT NULL,PRIMARY KEY(run,task));`);
  }
  active(run: string) {
    return !!this.db.query('SELECT 1 FROM board_review_runs WHERE run=?').get(run);
  }
  private areas(run: string) {
    return this.db
      .query<Area, string[]>('SELECT area,focus,files FROM board_review_areas WHERE run=? ORDER BY area')
      .all(run);
  }
  private steps(run: string) {
    return this.db
      .query<Step, string[]>('SELECT position,task,post,dependency FROM board_pipeline_steps WHERE run=? ORDER BY position')
      .all(run);
  }
  private seed(run: string, area: number, seed: Seed) {
    this.db
      .query('INSERT INTO board_review_areas VALUES(?,?,?,?,?,?)')
      .run(run, area, seed.focus, JSON.stringify(seed.files), seed.request ?? null, seed.selection ?? null);
    const insert = this.db.query('INSERT INTO board_pipeline_steps(run,position,title,brief,dependency) VALUES(?,?,?,?,?)');
    const position = 2 * (area - 1);
    insert.run(run, position, 'Review area ' + area, 'Inspect the assigned Git files and cite the evidence for each finding.', -1);
    insert.run(run, position + 1, 'Verify area ' + area, 'Independently check every finding from the paired review area.', position);
  }
  register(run: string, root: string, groups: TreeEntry[][]) {
    this.db.query('INSERT INTO board_review_runs VALUES(?,?)').run(run, root);
    groups.forEach((files, i) => this.seed(run, i + 1, { files, focus: '' }));
  }
  /** Answers whether this interaction already added the same area. */
  private repeated(run: Run, request: string, selection: string, focus: string): boolean {
    const old = this.db
      .query<{ selection: string; focus: string }, string[]>('SELECT selection,focus FROM board_review_areas WHERE run=? AND request=?')
      .get(run.id, request);
    if (!old) return false;
    if (old.selection !== selection || old.focus !== focus) throw new InvalidReview('This interaction already added another review area.');
    return true;
  }
  private checkOpen(run: Run) {
    const started = this.db
      .query('SELECT 1 FROM board_workers w JOIN board_run_workers l ON l.worker=w.id WHERE l.run=? AND w.task=?')
      .get(run.id, run.task);
    if (run.phase !== 'active' || run.deadline <= Date.now() || started)
      {throw new InvalidReview('Review areas can be added until the reporter starts.');}
  }
  private selectedFiles(run: string, path: string) {
    return this.db
      .query<{ files: string }, string[]>('SELECT files FROM board_review_areas WHERE run=? AND request IS NULL ORDER BY area')
      .all(run)
      .flatMap((a) => storedFiles(a.files).filter((f) => f.path === path || f.path.startsWith(path + '/')));
  }
  addArea(run: Run, selection: string, question: string, request: string) {
    const path = selection.replace(/\/$/, '');
    const focus = question.trim();
    if (!path || !focus || focus.length > 500 || !request)
      {throw new InvalidReview('Choose a tracked file or directory and a review question of up to 500 characters.');}
    if (this.repeated(run, request, path, focus)) return;
    this.checkOpen(run);
    const areas = this.areas(run.id);
    if (areas.length >= 24) throw new InvalidReview('This run has reached its 24-area limit.');
    const selected = this.selectedFiles(run.id, path);
    if (!selected.length) throw new InvalidReview('The selected path is absent from the pinned Git manifest.');
    this.seed(run.id, areas.length + 1, { files: selected, focus, request, selection: path });
  }
  role(run: Run, task: string): Role | undefined {
    const record = this.db
      .query<{ root: string }, string[]>('SELECT root FROM board_review_runs WHERE run=?')
      .get(run.id);
    if (!record) return undefined;
    if (record.root !== run.task) throw invalid();
    if (task === run.task) return { role: 'report', area: 0 };
    const step = this.db
      .query<{ position: number }, string[]>('SELECT position FROM board_pipeline_steps WHERE run=? AND task=?')
      .get(run.id, task);
    if (!step) throw invalid();
    return { role: step.position % 2 === 0 ? 'find' : 'verify', area: 1 + Math.floor(step.position / 2) };
  }
  private result(run: Run, task: string) {
    return this.db
      .query<Result, string[]>(
        `SELECT p.* FROM board_review_results p JOIN board_run_workers l ON l.worker=p.worker AND l.run=p.run
      JOIN board_workers w ON w.id=p.worker AND w.task=p.task AND w.thread=p.thread AND w.turn=p.turn AND w.epoch=p.epoch
      WHERE p.run=? AND p.task=? AND w.forum=?`
      )
      .get(run.id, task, run.forum);
  }
  completed(run: Run, task: Task) {
    const result = this.result(run, task.id);
    return !!result && task.state === 'completed' && task.epoch === result.epoch && task.holder === 'swarm:' + result.worker;
  }
  private bound(step: Step) {
    return step.task ? this.board.boundTask(step.task, step.post, step.post) : undefined;
  }
  /** The steps a task waits for, or the gate it already reached. */
  private dependencies(task: Task, role: Role, steps: Step[], root: Task): Array<Step | undefined> | Gate {
    if (role.role === 'report') return steps;
    if (endedBadly(root.state)) return 'lost';
    if (root.state === 'waiting') return 'waiting';
    const own = steps.find(s => s.task === task.id);
    if (!own || !this.bound(own) || !expectedNeeds(task, own, steps)) return 'lost';
    return role.role === 'verify' ? [steps[own.dependency]] : [];
  }
  private dependencyGate(run: Run, s: Step | undefined, steps: Step[]): Gate {
    if (!s?.task) return 'waiting';
    const t = this.bound(s);
    if (!t || !expectedNeeds(t, s, steps) || endedBadly(t.state) || (t.state === 'completed' && !this.completed(run, t))) return 'lost';
    return t.state === 'completed' ? 'ready' : 'waiting';
  }
  gate(run: Run, task: Task): Gate {
    const role = this.role(run, task.id);
    if (!role) return 'ready';
    const steps = this.steps(run.id);
    const root = this.board.boundTask(run.task, run.channel, run.boundary);
    if (!root || (root.state === 'completed' && !this.completed(run, root))) return 'lost';
    const dependencies = this.dependencies(task, role, steps, root);
    if (typeof dependencies === 'string') return dependencies;
    let pending = false;
    for (const s of dependencies) {
      const gate = this.dependencyGate(run, s, steps);
      if (gate === 'lost') return 'lost';
      if (gate === 'waiting') pending = true;
    }
    return pending ? 'waiting' : 'ready';
  }
  async audience(run: Run, task: string, member: string) {
    const role = this.role(run, task);
    if (!role) return true;
    const all = this.steps(run.id);
    const sources = role.role === 'report' ? all : role.role === 'verify' ? [all[(role.area - 1) * 2]] : [];
    for (const s of sources)
      {if (!s?.task || !this.bound(s) || !(await this.board.postAccess(member, s.post, 'read')) || !this.bound(s))
        {return false;}}
    return true;
  }
  private area(run: string, n: number) {
    const a = this.db
      .query<Area, [string, number]>('SELECT * FROM board_review_areas WHERE run=? AND area=?')
      .get(run, n);
    if (!a) throw invalid();
    return { ...a, files: storedFiles(a.files) };
  }
  private evidenceSource<T>(run: Run, step: Step | undefined, schema: z.ZodType<T>) {
    if (!step?.task) throw invalid();
    const result = this.result(run, step.task);
    if (!result) throw invalid();
    const { worker, thread, turn, document } = result;
    return { source: { task: step.task, post: step.post, worker, thread, turn }, document: schema.parse(JSON.parse(document)) };
  }
  private verified(run: Run): VerifiedArea[] {
    const steps = this.steps(run.id);
    return this.areas(run.id).map((a) => {
      const files = new Map(storedFiles(a.files).map((f) => [f.id, f]));
      const position = 2 * (a.area - 1);
      const origin = this.evidenceSource(run, steps[position], acceptedFindings);
      const checker = this.evidenceSource(run, steps[position + 1], acceptedVerdicts);
      if (origin.source.thread === checker.source.thread) throw invalid();
      return {
        area: a.area,
        files: files.size,
        manifestSha256: sha256Hex(a.files),
        focus: a.focus,
        finder: origin.source,
        verifier: checker.source,
        entries: evidenceEntries(a.area, files, origin.document, checker.document)
      };
    });
  }
  packet(run: Run, task: string) {
    const detail = this.role(run, task);
    if (!detail) throw invalid();
    const common = { run: run.id, revision: run.revision, goal: run.objective, ...detail };
    if (detail.role === 'report') return { ...common, areas: this.verified(run) };
    const a = this.area(run.id, detail.area);
    if (detail.role === 'find') return { ...common, focus: a.focus, files: a.files };
    const { source, document } = this.evidenceSource(run, this.steps(run.id)[(a.area - 1) * 2], acceptedFindings);
    return {
      ...common,
      focus: a.focus,
      files: a.files,
      finder: { task: source.task, thread: source.thread, turn: source.turn },
      findings: document
    };
  }
  private async checkedDocument(run: Run, role: Role, submission: ReviewSubmission & { thread: string }): Promise<ReviewDocument> {
    const { spec, output, thread } = submission;
    if (role.role === 'find') return checkedFindings(output.findings, this.area(run.id, role.area).files, spec);
    if (role.role === 'verify') {
      const finder = this.evidenceSource(run, this.steps(run.id)[(role.area - 1) * 2], acceptedFindings);
      if (finder.source.thread === thread) throw invalid();
      return checkedVerdicts(output.verdicts, finder.document.length, spec.reviewFormat);
    }
    const all = this.verified(run);
    if (all.some((a) => a.finder.thread === thread || a.verifier.thread === thread)) throw invalid();
    const confirmed = all.flatMap((a) => a.entries.filter((e) => e.disposition === 'confirmed'));
    return spec.reviewFormat
      ? checkedReport(output.issues, output.summary, confirmed)
      : checkedPriority(output.priority, confirmed.map((e) => e.id));
  }
  private stillSent(run: Run, submission: ReviewSubmission & { thread: string }, role: Role) {
    const { job, turn, thread } = submission;
    return !!this.db
      .query(
        `SELECT 1 FROM board_workers w JOIN board_run_workers l ON l.worker=w.id JOIN board_runs r ON r.id=l.run
        WHERE l.run=? AND r.phase='active' AND r.deadline>? AND w.id=? AND w.task=? AND w.epoch=? AND w.thread=? AND w.turn=?
        AND w.stage='sent' AND w.stop IS NULL AND json_extract(w.spec,'$.reviewRole')=?`
      )
      .get(run.id, Date.now(), job.id, job.task, job.epoch, thread, turn, role.role);
  }
  async accept(run: Run, submission: ReviewSubmission, guard: () => Promise<void>) {
    const { job, turn } = submission;
    const role = this.role(run, job.task);
    const thread = job.thread;
    if (!role || !thread) throw invalid();
    const sent = { ...submission, thread };
    const document = await this.checkedDocument(run, role, sent);
    await guard();
    const json = JSON.stringify(document);
    if (!this.stillSent(run, sent, role)) throw invalid();
    this.db
      .query('INSERT OR IGNORE INTO board_review_results VALUES(?,?,?,?,?,?,?)')
      .run(run.id, job.task, job.id, thread, turn, job.epoch, json);
    const saved = this.result(run, job.task);
    if (!saved || saved.worker !== job.id || saved.document !== json || saved.turn !== turn) throw invalid();
    return acceptSummary(role, document);
  }
  report(run: Run) {
    const root = this.board.inThread(run.channel);
    if (run.phase !== 'completed' || root?.id !== run.task || this.gate(run, root) !== 'ready' || !this.completed(run, root))
      {throw invalid();}
    const reporter = this.result(run, root.id);
    if (!reporter) throw invalid();
    const document = acceptedReport.parse(JSON.parse(reporter.document));
    return reportText(run, { ...reporter, task: root.id }, document, this.verified(run));
  }
}
