import type { Database } from 'bun:sqlite';
import type { BoardService } from './board-service.js';
import type { Task } from './board.js';
import type { Run } from './swarm-runs.js';
import type { WorkerSpec } from './swarm-provider.js';
import {
  checkedFindings,
  checkedPriority,
  checkedReport,
  checkedVerdicts,
  InvalidReview,
  type Finding,
  type ReviewRole,
  type ReviewReport,
  type TreeEntry,
  type Verdict
} from './review-evidence.js';

type Area = { area: number; focus: string; files: string };
type Step = { position: number; task: string | null; post: string | null; dependency: number };
type Result = { worker: string; thread: string; turn: string; epoch: number; document: string };
type Role = { role: ReviewRole; area: number };
type Evidence = {
  id: string;
  path: string;
  line: number;
  severity: Finding['severity'];
  originalSeverity?: Finding['severity'];
  observation: string;
  evidence: string;
  disposition: string;
  reason: string;
};
type AcceptedWorker = { id: string; thread: string | null; task: string; epoch: number };
const invalid = () => new InvalidReview('The Review run lost its original task, worker or verified evidence.');

export class ReviewScenario {
  constructor(
    private db: Database,
    private board: BoardService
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
      .query<
        Step,
        string[]
      >('SELECT position,task,post,dependency FROM board_pipeline_steps WHERE run=? ORDER BY position')
      .all(run);
  }
  private seed(run: string, area: number, files: TreeEntry[], focus: string, request?: string, selection?: string) {
    this.db
      .query('INSERT INTO board_review_areas VALUES(?,?,?,?,?,?)')
      .run(run, area, focus, JSON.stringify(files), request ?? null, selection ?? null);
    const insert = this.db.query(
      'INSERT INTO board_pipeline_steps(run,position,title,brief,dependency) VALUES(?,?,?,?,?)'
    );
    const position = 2 * (area - 1);
    insert.run(
      run,
      position,
      'Review area ' + area,
      'Inspect the assigned Git files and cite the evidence for each finding.',
      -1
    );
    insert.run(
      run,
      position + 1,
      'Verify area ' + area,
      'Independently check every finding from the paired review area.',
      position
    );
  }
  register(run: string, root: string, groups: TreeEntry[][]) {
    this.db.query('INSERT INTO board_review_runs VALUES(?,?)').run(run, root);
    groups.forEach((files, i) => this.seed(run, i + 1, files, ''));
  }
  addArea(run: Run, path: string, focus: string, request: string) {
    path = path.replace(/\/$/, '');
    focus = focus.trim();
    if (!path || !focus || focus.length > 500 || !request)
      throw new InvalidReview('Choose a tracked file or directory and a review question of up to 500 characters.');
    const old = this.db
      .query<
        { selection: string; focus: string },
        string[]
      >('SELECT selection,focus FROM board_review_areas WHERE run=? AND request=?')
      .get(run.id, request);
    if (old) {
      if (old.selection !== path || old.focus !== focus)
        throw new InvalidReview('This interaction already added another review area.');
      return;
    }
    if (
      run.phase !== 'active' ||
      run.deadline <= Date.now() ||
      this.db
        .query('SELECT 1 FROM board_workers w JOIN board_run_workers l ON l.worker=w.id WHERE l.run=? AND w.task=?')
        .get(run.id, run.task)
    )
      throw new InvalidReview('Review areas can be added until the reporter starts.');
    const areas = this.areas(run.id);
    if (areas.length >= 24) throw new InvalidReview('This run has reached its 24-area limit.');
    const selected = this.db
      .query<{ files: string }, string[]>(
        'SELECT files FROM board_review_areas WHERE run=? AND request IS NULL ORDER BY area'
      )
      .all(run.id)
      .flatMap((a) =>
        (JSON.parse(a.files) as TreeEntry[]).filter((f) => f.path === path || f.path.startsWith(path + '/'))
      );
    if (!selected.length) throw new InvalidReview('The selected path is absent from the pinned Git manifest.');
    this.seed(run.id, areas.length + 1, selected, focus, request, path);
  }
  role(run: Run, task: string): Role | undefined {
    const record = this.db
      .query<{ root: string }, string[]>('SELECT root FROM board_review_runs WHERE run=?')
      .get(run.id);
    if (!record) return;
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
    return (
      !!result && task.state === 'completed' && task.epoch === result.epoch && task.holder === 'swarm:' + result.worker
    );
  }
  private bound(step: Step) {
    if (!step.post || !step.task) return;
    const t = this.board.inThread(step.post);
    if (t?.id === step.task && t.recordAfter === step.post) return t;
  }
  gate(run: Run, task: Task): 'ready' | 'waiting' | 'lost' {
    const role = this.role(run, task.id);
    if (!role) return 'ready';
    const steps = this.steps(run.id);
    const root = this.board.inThread(run.channel);
    if (root?.id !== run.task || root.recordAfter !== run.boundary) return 'lost';
    if (root.state === 'completed' && !this.completed(run, root)) return 'lost';
    if (role.role !== 'report' && ['failed', 'canceled'].includes(root.state)) return 'lost';
    if (role.role !== 'report' && root.state === 'waiting') return 'waiting';
    const own = steps.find((s) => s.task === task.id);
    if (
      role.role !== 'report' &&
      (!own ||
        !this.bound(own) ||
        JSON.stringify(task.needs) !== JSON.stringify(own.dependency < 0 ? [] : [steps[own.dependency]?.task]))
    )
      return 'lost';
    const dependencies = role.role === 'report' ? steps : role.role === 'verify' ? [steps[own!.dependency]!] : [];
    let pending = false;
    for (const s of dependencies) {
      if (!s?.task) {
        pending = true;
        continue;
      }
      const t = this.bound(s);
      if (
        !t ||
        JSON.stringify(t.needs) !== JSON.stringify(s.dependency < 0 ? [] : [steps[s.dependency]?.task]) ||
        ['failed', 'canceled'].includes(t.state) ||
        (t.state === 'completed' && !this.completed(run, t))
      )
        return 'lost';
      if (t.state !== 'completed') pending = true;
    }
    return pending ? 'waiting' : 'ready';
  }
  async audience(run: Run, task: string, member: string) {
    const role = this.role(run, task);
    if (!role) return true;
    const all = this.steps(run.id);
    const sources = role.role === 'report' ? all : role.role === 'verify' ? [all[(role.area - 1) * 2]!] : [];
    for (const s of sources)
      if (!s || !this.bound(s) || !(await this.board.postAccess(member, s.post!, 'read')) || !this.bound(s))
        return false;
    return true;
  }
  private area(run: string, n: number) {
    const a = this.db
      .query<Area, [string, number]>('SELECT * FROM board_review_areas WHERE run=? AND area=?')
      .get(run, n);
    if (!a) throw invalid();
    return { ...a, files: JSON.parse(a.files) as TreeEntry[] };
  }
  private verified(run: Run) {
    const steps = this.steps(run.id);
    return this.areas(run.id).map((a) => {
      const files = new Map((JSON.parse(a.files) as TreeEntry[]).map((f) => [f.id, f]));
      const find = steps[(a.area - 1) * 2]!,
        verify = steps[(a.area - 1) * 2 + 1]!;
      const origin = this.result(run, find.task!),
        checker = this.result(run, verify.task!);
      if (!origin || !checker || origin.thread === checker.thread) throw invalid();
      const findings = JSON.parse(origin.document) as Finding[],
        verdicts = JSON.parse(checker.document) as Verdict[];
      const entries: Evidence[] = findings.map((f, i) => ({
        id: a.area + '.' + (i + 1),
        path: files.get(f.file)!.path,
        line: f.line,
        severity: verdicts[i]!.severity ?? f.severity,
        ...(verdicts[i]!.severity && verdicts[i]!.severity !== f.severity ? { originalSeverity: f.severity } : {}),
        observation: f.observation,
        evidence: f.evidence,
        disposition: verdicts[i]!.disposition,
        reason: verdicts[i]!.reason
      }));
      const source = (s: Step, r: Result) => ({
        task: s.task!,
        post: s.post!,
        worker: r.worker,
        thread: r.thread,
        turn: r.turn
      });
      return {
        area: a.area,
        files: files.size,
        manifestSha256: new Bun.CryptoHasher('sha256').update(a.files).digest('hex'),
        focus: a.focus,
        finder: source(find, origin),
        verifier: source(verify, checker),
        entries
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
    const find = this.steps(run.id)[(a.area - 1) * 2]!;
    const receipt = this.result(run, find.task!);
    if (!receipt) throw invalid();
    return {
      ...common,
      focus: a.focus,
      files: a.files,
      finder: { task: find.task, thread: receipt.thread, turn: receipt.turn },
      findings: JSON.parse(receipt.document)
    };
  }
  async accept(
    run: Run,
    job: AcceptedWorker,
    turn: string,
    spec: WorkerSpec & { reviewFormat?: 2 },
    output: Record<string, unknown>,
    guard: () => Promise<void>
  ) {
    const role = this.role(run, job.task);
    if (!role || !job.thread) throw invalid();
    let document: unknown[] | ReviewReport;
    if (role.role === 'find')
      document = await checkedFindings(output.findings, this.area(run.id, role.area).files, spec);
    else if (role.role === 'verify') {
      const finder = this.steps(run.id)[(role.area - 1) * 2]!;
      const source = this.result(run, finder.task!);
      if (!source || source.thread === job.thread) throw invalid();
      document = checkedVerdicts(output.verdicts, (JSON.parse(source.document) as Finding[]).length, spec.reviewFormat);
    } else {
      const all = this.verified(run);
      if (all.some((a) => a.finder.thread === job.thread || a.verifier.thread === job.thread)) throw invalid();
      const confirmed = all.flatMap((a) => a.entries.filter((e) => e.disposition === 'confirmed'));
      document = spec.reviewFormat
        ? checkedReport(output.issues, output.summary, confirmed)
        : checkedPriority(
            output.priority,
            confirmed.map((e) => e.id)
          );
    }
    await guard();
    const json = JSON.stringify(document);
    if (
      !this.db
        .query(
          `SELECT 1 FROM board_workers w JOIN board_run_workers l ON l.worker=w.id JOIN board_runs r ON r.id=l.run
        WHERE l.run=? AND r.phase='active' AND r.deadline>? AND w.id=? AND w.task=? AND w.epoch=? AND w.thread=? AND w.turn=?
        AND w.stage='sent' AND w.stop IS NULL AND json_extract(w.spec,'$.reviewRole')=?`
        )
        .get(run.id, Date.now(), job.id, job.task, job.epoch, job.thread, turn, role.role)
    )
      throw invalid();
    this.db
      .query('INSERT OR IGNORE INTO board_review_results VALUES(?,?,?,?,?,?,?)')
      .run(run.id, job.task, job.id, job.thread, turn, job.epoch, json);
    const saved = this.result(run, job.task);
    if (!saved || saved.worker !== job.id || saved.document !== json || saved.turn !== turn) throw invalid();
    if (!Array.isArray(document))
      return 'Review complete. ' + document.issues.length + ' confirmed issues. Open Read report on the run card.';
    return role.role === 'find'
      ? document.length + ' findings submitted for independent verification.'
      : role.role === 'verify'
        ? document.length + ' findings independently checked.'
        : 'Review complete. ' + document.length + ' confirmed findings. Open Read report on the run card.';
  }
  report(run: Run) {
    const root = this.board.inThread(run.channel);
    if (
      run.phase !== 'completed' ||
      root?.id !== run.task ||
      this.gate(run, root) !== 'ready' ||
      !this.completed(run, root)
    )
      throw invalid();
    const reporter = this.result(run, root.id)!;
    const document = JSON.parse(reporter.document) as string[] | ReviewReport;
    const grouped = Array.isArray(document) ? undefined : document;
    const priority = Array.isArray(document) ? document : document.issues.flatMap((g) => g.findings);
    const headings = new Map(
      grouped?.issues.map((g, i) => [
        g.findings[0]!,
        [
          'Issue ' + (i + 1) + ' · ' + g.findings.length + ' confirmed citation' + (g.findings.length === 1 ? '' : 's'),
          'Suggested fix · ' + g.fix
        ]
      ])
    );
    const areas = this.verified(run);
    const entries = areas.flatMap((a) => a.entries),
      byId = new Map(entries.map((e) => [e.id, e]));
    const ordered = [...priority.map((id) => byId.get(id)!), ...entries.filter((e) => e.disposition !== 'confirmed')];
    const lines = [
      'Review report',
      run.objective,
      'Revision ' + run.revision,
      'Run ' + run.id,
      'Reporter · task ' +
        root.id +
        ' · post ' +
        run.channel +
        ' · worker ' +
        reporter.worker +
        ' · session ' +
        reporter.thread +
        ' · turn ' +
        reporter.turn,
      '',
      ...(grouped ? [grouped.summary, ''] : []),
      priority.length ? priority.length + ' confirmed findings' : 'No confirmed findings'
    ];
    for (const e of ordered)
      lines.push(
        '',
        ...(headings.get(e.id) ?? []),
        '[' + e.disposition + '] ' + e.id + ' · ' + e.severity + ' · ' + JSON.stringify(e.path) + ':' + e.line,
        ...(e.originalSeverity ? ['Finder severity · ' + e.originalSeverity] : []),
        e.observation,
        e.evidence,
        'Verification · ' + e.reason
      );
    for (const a of areas)
      lines.push(
        '',
        'Area ' + a.area + ' · ' + a.files + ' tracked entries · ' + a.entries.length + ' findings',
        'Manifest SHA-256 ' + a.manifestSha256,
        ...(a.focus ? ['Focus · ' + a.focus] : []),
        ...[a.finder, a.verifier].map(
          (s) =>
            'Task ' +
            s.task +
            ' · post ' +
            s.post +
            ' · worker ' +
            s.worker +
            ' · session ' +
            s.thread +
            ' · turn ' +
            s.turn
        )
      );
    return lines.join('\n') + '\n';
  }
}
