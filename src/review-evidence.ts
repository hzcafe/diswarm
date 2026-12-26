import { z } from 'zod';
import { outputSchema, workerReport } from './worker-report.js';
import type { WorkerSpec } from './swarm-provider.js';

export type ReviewRole = 'find' | 'verify' | 'report';
export type TreeEntry = { id: number; path: string; oid: string; mode: string; rawPath?: string };
export class InvalidReview extends Error {}
export const reviewInputFile = '.git/discordex-review.json';

// Consume the pinned tree as NUL-delimited bytes. No worktree paths, ignore rules or symlink targets participate.
async function gitOutput(repository: string, args: string[], consume: (chunk: Buffer) => void) {
  const proc = Bun.spawn(['git', '--no-replace-objects', '-C', repository, ...args], {
    env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'ignore',
    timeout: 60000
  });
  try {
    for await (const bytes of proc.stdout) consume(Buffer.from(bytes));
    if ((await proc.exited) !== 0) throw new InvalidReview('Could not read the registered Git tree.');
  } finally {
    if (proc.exitCode === null) proc.kill();
  }
}
export async function reviewAreas(repository: string, revision: string, limit: number): Promise<TreeEntry[][]> {
  const files: TreeEntry[] = [];
  const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let tail = Buffer.alloc(0);
  await gitOutput(repository, ['ls-tree', '-r', '-z', '--full-tree', revision], (chunk) => {
    const bytes = tail.length ? Buffer.concat([tail, chunk]) : chunk;
    let start = 0;
      let end;
    while ((end = bytes.indexOf(0, start)) !== -1) {
      const tab = bytes.indexOf(9, start);
      if (tab < start || tab >= end) throw new InvalidReview('Git returned an invalid tree entry.');
      const [mode, , oid] = bytes.toString('ascii', start, tab).split(' ');
      if (mode === undefined || oid === undefined) throw new InvalidReview('Git returned an invalid tree entry.');
      const name = bytes.subarray(tab + 1, end);
      let path: string; let rawPath: string | undefined;
      try {
        path = utf8.decode(name);
      } catch {
        rawPath = name.toString('hex');
        path = '[Git path bytes ' + rawPath + ']';
      }
      files.push({ id: files.length + 1, path, oid, mode, ...(rawPath ? { rawPath } : {}) });
      start = end + 1;
    }
    tail = Buffer.from(bytes.subarray(start));
  });
  if (tail.length) throw new InvalidReview('Git returned an incomplete review manifest.');
  if (!files.length) return [[]];
  // Contiguous slices keep neighboring Git paths together, including wide directories and top-level files.
  const count = Math.min(files.length, limit);
  return Array.from({ length: count }, (_, i) =>
    files.slice(Math.floor((i * files.length) / count), Math.floor(((i + 1) * files.length) / count))
  );
}
const index = z.int().min(1);
const severity = z.enum(['high', 'medium', 'low']);
const detail = z.string().refine(text => text.length <= 1200 && !!text.trim()).trim();
const finding = z.object({ file: index, line: index, severity, observation: detail, evidence: detail });
const verdict = z.object({ finding: index, disposition: z.enum(['confirmed', 'rejected', 'duplicate']), reason: detail });
const reviewedVerdict = z.union([
  verdict.extend({ disposition: z.enum(['confirmed']), severity }),
  verdict.extend({ disposition: z.enum(['rejected', 'duplicate']), severity: z.null() }),
]);
const issue = z.object({ findings: z.array(z.string()).nonempty(), fix: detail });
export type Finding = z.infer<typeof finding>;
export type Verdict = z.infer<typeof reviewedVerdict> | (z.infer<typeof verdict> & { severity?: never });
const report = z.object({ summary: workerReport.shape.summary, issues: issue.array() });
export type ReviewReport = z.infer<typeof report>;
export const acceptedFindings = finding.array();
export const acceptedVerdicts = z.union([reviewedVerdict, verdict.extend({ severity: z.undefined().optional() })]).array();
export const acceptedReport = z.union([report, z.string().array()]);

const schemas: Record<ReviewRole, (format?: 2) => Record<string, unknown>> = {
  find: () => outputSchema(workerReport.extend({ findings: acceptedFindings })),
  verify: format => outputSchema(workerReport.extend({ verdicts: (format ? reviewedVerdict : verdict).array() })),
  report: format => outputSchema(format
    ? workerReport.extend({ issues: issue.array() })
    : workerReport.extend({ priority: z.array(z.string()) })),
};
export function reviewSchema(role: ReviewRole, format?: 2): Record<string, unknown> {
  return schemas[role](format);
}
export const roleName: Record<ReviewRole, string> = { find: 'Finder', verify: 'Verifier', report: 'Reporter' };
const instructions: Record<ReviewRole, string> = {
  find:
    'Read the assigned files and the review goal from ' +
    reviewInputFile +
    '. Inspect the pinned source for concrete correctness or maintainability findings. Return each finding with its assigned numeric file ID, one-based line, severity, observation and supporting evidence. An empty findings array is a valid result. The checkout is read-only.',
  verify:
    'Read ' +
    reviewInputFile +
    '. Independently inspect the pinned source for each finding. Return one verdict for every one-based finding number, with disposition confirmed, rejected or duplicate and a reason grounded in the source. When the list is empty return an empty verdicts array.',
  report:
    'Read the verified findings in ' +
    reviewInputFile +
    '. Return each confirmed finding ID exactly once in priority order. Leave rejected and duplicate IDs out of priority. The report retains the verifier’s reasons and citations. Return an empty priority array if nothing was confirmed.'
};
export function reviewInstructions(role: ReviewRole, format?: 2) {
  if (role === 'report' && format)
    {return (
      'Read the independent verdicts in ' +
      reviewInputFile +
      '. Write a short summary for the maintainers. List confirmed issues in priority order, highest severity first. ' +
      'Each issue has a findings array of verified IDs for that same defect, and a one-sentence proposed fix. Merge repeated findings across areas. ' +
      'Include every confirmed ID exactly once. Keep rejected and duplicate verdicts out of issues. If nothing was confirmed, return an empty issues array.'
    );}
  if (role === 'verify' && format)
    {return (
      instructions.verify +
      ' Give each confirmed finding your independently assessed severity. Use null for other verdicts.'
    );}
  return instructions[role];
}
export async function gitLineCount(repository: string, entry: TreeEntry) {
  if (entry.mode === '160000') return 1;
  let count = 0; let last = -1;
  await gitOutput(repository, ['cat-file', 'blob', entry.oid], (chunk) => {
    for (let at = chunk.indexOf(10); at !== -1; at = chunk.indexOf(10, at + 1)) count++;
    last = chunk.at(-1) ?? last;
  });
  return count + (last >= 0 && last !== 10 ? 1 : 0);
}
export async function checkedFindings(input: unknown, files: TreeEntry[], spec: WorkerSpec): Promise<Finding[]> {
  if (!Array.isArray(input) || input.length > 50) throw new InvalidReview('Each area accepts up to 50 cited findings.');
  const entries = new Map(files.map((f) => [f.id, f]));
    const lines = new Map<string, number>();
  const parsed = acceptedFindings.safeParse(input);
  if (!parsed.success) throw new InvalidReview('A finding has an invalid citation, severity or evidence.');
  for (const f of parsed.data) {
    const entry = entries.get(f.file);
    if (!entry) throw new InvalidReview('A finding has an invalid citation, severity or evidence.');
    const count = lines.get(entry.oid) ?? await gitLineCount(spec.cwd, entry);
    lines.set(entry.oid, count);
    if (f.line > count) throw new InvalidReview('A finding cites a line outside its pinned Git object.');
  }
  return parsed.data;
}
export function checkedVerdicts(input: unknown, count: number, format?: 2): Verdict[] {
  if (!Array.isArray(input) || input.length !== count)
    {throw new InvalidReview('The verifier must account for every finding.');}
  const rows = (format ? reviewedVerdict : verdict).array().safeParse(input);
  if (!rows.success) throw new InvalidReview('The verifier returned an invalid disposition, reason or severity.');
  const sorted = rows.data.toSorted((a, b) => a.finding - b.finding);
  if (sorted.some((v, i) => v.finding !== i + 1))
    {throw new InvalidReview('The verifier returned a missing or duplicate finding.');}
  return sorted;
}
export function checkedPriority(input: unknown, expected: string[]): string[] {
  const remaining = new Set(expected);
  if (!Array.isArray(input) || input.length !== expected.length || !input.every(id => remaining.delete(id)))
    {throw new InvalidReview('The report must account for exactly the confirmed findings.');}
  return input;
}
export function checkedReport(
  input: unknown,
  summary: unknown,
  confirmed: Array<{ id: string; severity: Finding['severity'] }>
): ReviewReport {
  const title = workerReport.shape.summary.safeParse(summary);
  if (!Array.isArray(input) || input.length > confirmed.length || !title.success)
    {throw new InvalidReview('The report needs a summary and an issue for each distinct confirmed defect.');}
  const groups = issue.array().safeParse(input);
  if (!groups.success) throw new InvalidReview('Each issue needs its confirmed source IDs and a proposed fix.');
  const issues = groups.data;
  const rank = { high: 0, medium: 1, low: 2 };
  const levels = new Map(confirmed.map(e => [e.id, rank[e.severity]]));
  checkedPriority(
    issues.flatMap((g) => g.findings),
    confirmed.map((e) => e.id)
  );
  const level = (g: (typeof issues)[number]) => Math.min(...g.findings.map((id) => levels.get(id) ?? rank.low));
  return { summary: title.data, issues: issues.toSorted((a, b) => level(a) - level(b)) };
}
