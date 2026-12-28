import { z } from 'zod';
import type { Task } from './board.js';
import type { Run } from './swarm-runs.js';
import type { StepPost } from './pipeline-planner.js';
import type { WorkerSpec } from './swarm-provider.js';
import { InvalidReview, type Finding, type ReviewReport, type ReviewRole, type TreeEntry, type Verdict } from './review-evidence.js';

export type Area = { area: number; focus: string; files: string };
export type Step = StepPost & { position: number; dependency: number };
export type Result = { worker: string; thread: string; turn: string; epoch: number; document: string };
export type Role = { role: 'report'; area: 0 } | { role: Exclude<ReviewRole, 'report'>; area: number };
export type Evidence = {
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
export type AcceptedWorker = { id: string; thread: string | null; task: string; epoch: number };
/** A worker's finished review turn: who ran it, on which turn and spec, and what it returned. */
export interface ReviewSubmission {
  job: AcceptedWorker;
  turn: string;
  spec: WorkerSpec & { reviewFormat?: 2 };
  output: Record<string, unknown>;
}
export type ReviewDocument = unknown[] | ReviewReport;
export type EvidenceSource = { task: string; post: string; worker: string; thread: string; turn: string };
export type VerifiedArea = {
  area: number; files: number; manifestSha256: string; focus: string; finder: EvidenceSource; verifier: EvidenceSource; entries: Evidence[];
};

export function expectedNeeds(task: Task, step: Step, steps: Step[]) {
  if (step.dependency < 0) return task.needs.length === 0;
  return task.needs.length === 1 && task.needs[0] === steps[step.dependency]?.task;
}
export const invalid = () => new InvalidReview('The Review run lost its original task, worker or verified evidence.');
export const endedBadly = (state: Task['state']) => state === 'failed' || state === 'canceled';

const treeEntries = z.array(z.object({ id: z.number(), path: z.string(), oid: z.string(), mode: z.string(), rawPath: z.string().optional() }));
/** The files of an area as stored in SQLite. */
export const storedFiles = (files: string): TreeEntry[] => treeEntries.parse(JSON.parse(files));

export function evidenceEntries(area: number, files: Map<number, TreeEntry>, findings: Finding[], verdicts: Verdict[]): Evidence[] {
  return findings.map((f, i) => {
    const file = files.get(f.file); const verdict = verdicts[i];
    if (!file || !verdict) throw invalid();
    return {
      id: area + '.' + (i + 1),
      path: file.path,
      line: f.line,
      severity: verdict.severity ?? f.severity,
      ...(verdict.severity && verdict.severity !== f.severity ? { originalSeverity: f.severity } : {}),
      observation: f.observation,
      evidence: f.evidence,
      disposition: verdict.disposition,
      reason: verdict.reason
    };
  });
}

export function acceptSummary(role: Role, document: ReviewDocument): string {
  if (!Array.isArray(document)) return 'Review complete. ' + document.issues.length + ' confirmed issues. Open Read report on the run card.';
  if (role.role === 'find') return document.length + ' findings submitted for independent verification.';
  if (role.role === 'verify') return document.length + ' findings independently checked.';
  return 'Review complete. ' + document.length + ' confirmed findings. Open Read report on the run card.';
}

const sourceLine = (s: EvidenceSource) => `Task ${s.task} · post ${s.post} · worker ${s.worker} · session ${s.thread} · turn ${s.turn}`;

function evidenceLines(e: Evidence, heading: string[]): string[] {
  return [
    '',
    ...heading,
    '[' + e.disposition + '] ' + e.id + ' · ' + e.severity + ' · ' + JSON.stringify(e.path) + ':' + e.line,
    ...(e.originalSeverity ? ['Finder severity · ' + e.originalSeverity] : []),
    e.observation,
    e.evidence,
    'Verification · ' + e.reason
  ];
}

function areaLines(a: VerifiedArea): string[] {
  return [
    '',
    'Area ' + a.area + ' · ' + a.files + ' tracked entries · ' + a.entries.length + ' findings',
    'Manifest SHA-256 ' + a.manifestSha256,
    ...(a.focus ? ['Focus · ' + a.focus] : []),
    ...[a.finder, a.verifier].map(sourceLine)
  ];
}

function issueHeadings(grouped: ReviewReport | undefined): Map<string, string[]> {
  return new Map(grouped?.issues.flatMap((g, i) => {
    const [first] = g.findings;
    if (first === undefined) return [];
    const heading = ['Issue ' + (i + 1) + ' · ' + g.findings.length + ' confirmed citation' + (g.findings.length === 1 ? '' : 's'), 'Suggested fix · ' + g.fix];
    return [[first, heading] as const];
  }));
}

export function reportText(run: Run, reporter: Result & { task: string }, document: ReviewReport | string[], areas: VerifiedArea[]): string {
  const grouped = Array.isArray(document) ? undefined : document;
  const priority = Array.isArray(document) ? document : document.issues.flatMap((g) => g.findings);
  const headings = issueHeadings(grouped);
  const entries = areas.flatMap((a) => a.entries);
  const byId = new Map(entries.map((e) => [e.id, e]));
  const confirmed = priority.map((id) => {
    const entry = byId.get(id);
    if (!entry) throw invalid();
    return entry;
  });
  const ordered = [...confirmed, ...entries.filter((e) => e.disposition !== 'confirmed')];
  const lines = [
    'Review report',
    run.objective,
    'Revision ' + run.revision,
    'Run ' + run.id,
    `Reporter · task ${reporter.task} · post ${run.channel} · worker ${reporter.worker} · session ${reporter.thread} · turn ${reporter.turn}`,
    '',
    ...(grouped ? [grouped.summary, ''] : []),
    priority.length ? priority.length + ' confirmed findings' : 'No confirmed findings',
    ...ordered.flatMap(e => evidenceLines(e, headings.get(e.id) ?? [])),
    ...areas.flatMap(areaLines),
  ];
  return lines.join('\n') + '\n';
}
