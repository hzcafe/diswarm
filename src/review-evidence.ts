import type { WorkerSpec } from './swarm-provider.js';

export type ReviewRole = 'find' | 'verify' | 'report';
export type TreeEntry = { id: number; path: string; oid: string; mode: string; rawPath?: string };
export type Finding = {
  file: number;
  line: number;
  severity: 'high' | 'medium' | 'low';
  observation: string;
  evidence: string;
};
export type Verdict = {
  finding: number;
  disposition: 'confirmed' | 'rejected' | 'duplicate';
  reason: string;
  severity?: Finding['severity'] | null;
};
export type ReviewReport = { summary: string; issues: { findings: string[]; fix: string }[] };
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
    let start = 0,
      end;
    while ((end = bytes.indexOf(0, start)) !== -1) {
      const tab = bytes.indexOf(9, start);
      if (tab < start || tab >= end) throw new InvalidReview('Git returned an invalid tree entry.');
      const [mode, , oid] = bytes.toString('ascii', start, tab).split(' ');
      const name = bytes.subarray(tab + 1, end);
      let path: string, rawPath: string | undefined;
      try {
        path = utf8.decode(name);
      } catch {
        rawPath = name.toString('hex');
        path = '[Git path bytes ' + rawPath + ']';
      }
      files.push({ id: files.length + 1, path, oid: oid!, mode: mode!, ...(rawPath ? { rawPath } : {}) });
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
const textField = { type: 'string' } as const;
const integerField = { type: 'integer', minimum: 1 } as const;
const object = (properties: Record<string, unknown>) => ({
  type: 'object',
  additionalProperties: false,
  required: Object.keys(properties),
  properties
});
const finding = object({
  file: integerField,
  line: integerField,
  severity: { type: 'string', enum: ['high', 'medium', 'low'] },
  observation: textField,
  evidence: textField
});
const verdict = object({
  finding: integerField,
  disposition: { type: 'string', enum: ['confirmed', 'rejected', 'duplicate'] },
  reason: textField
});
const reviewedVerdict = object({
  ...verdict.properties,
  severity: { type: ['string', 'null'], enum: ['high', 'medium', 'low', null] }
});
const issue = object({ findings: { type: 'array', items: textField }, fix: textField });
export function reviewSchema(role: ReviewRole, format?: 2) {
  const key = role === 'find' ? 'findings' : role === 'verify' ? 'verdicts' : format ? 'issues' : 'priority';
  const items =
    role === 'find' ? finding : role === 'verify' ? (format ? reviewedVerdict : verdict) : format ? issue : textField;
  return object({
    status: { type: 'string', enum: ['completed', 'blocked', 'failed'] },
    summary: textField,
    [key]: { type: 'array', items }
  });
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
    return (
      'Read the independent verdicts in ' +
      reviewInputFile +
      '. Write a short summary for the maintainers. List confirmed issues in priority order, highest severity first. ' +
      'Each issue has a findings array of verified IDs for that same defect, and a one-sentence proposed fix. Merge repeated findings across areas. ' +
      'Include every confirmed ID exactly once. Keep rejected and duplicate verdicts out of issues. If nothing was confirmed, return an empty issues array.'
    );
  if (role === 'verify' && format)
    return (
      instructions.verify +
      ' Give each confirmed finding your independently assessed severity. Use null for other verdicts.'
    );
  return instructions[role];
}
function detail(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim() && value.length <= 1200;
}
export async function gitLineCount(repository: string, entry: TreeEntry) {
  if (entry.mode === '160000') return 1;
  let count = 0, last = -1;
  await gitOutput(repository, ['cat-file', 'blob', entry.oid], (chunk) => {
    for (let at = chunk.indexOf(10); at !== -1; at = chunk.indexOf(10, at + 1)) count++;
    if (chunk.length) last = chunk[chunk.length - 1]!;
  });
  return count + (last >= 0 && last !== 10 ? 1 : 0);
}
export async function checkedFindings(input: unknown, files: TreeEntry[], spec: WorkerSpec): Promise<Finding[]> {
  if (!Array.isArray(input) || input.length > 50) throw new InvalidReview('Each area accepts up to 50 cited findings.');
  const entries = new Map(files.map((f) => [f.id, f])),
    lines = new Map<string, number>();
  const found: Finding[] = [];
  for (const f of input) {
    const entry = entries.get(f?.file);
    if (
      !entry ||
      !Number.isSafeInteger(f.line) ||
      f.line < 1 ||
      !['high', 'medium', 'low'].includes(f.severity) ||
      !detail(f.observation) ||
      !detail(f.evidence)
    )
      throw new InvalidReview('A finding has an invalid citation, severity or evidence.');
    if (!lines.has(entry.oid)) {
      lines.set(entry.oid, await gitLineCount(spec.cwd, entry));
    }
    if (f.line > lines.get(entry.oid)!)
      throw new InvalidReview('A finding cites a line outside its pinned Git object.');
    found.push({
      file: f.file,
      line: f.line,
      severity: f.severity,
      observation: f.observation.trim(),
      evidence: f.evidence.trim()
    });
  }
  return found;
}
export function checkedVerdicts(input: unknown, count: number, format?: 2): Verdict[] {
  if (!Array.isArray(input) || input.length !== count)
    throw new InvalidReview('The verifier must account for every finding.');
  const rows = [...input].sort((a, b) => a?.finding - b?.finding);
  return rows.map((v, i) => {
    if (v?.finding !== i + 1 || !['confirmed', 'rejected', 'duplicate'].includes(v.disposition) || !detail(v.reason))
      throw new InvalidReview('The verifier returned a missing, duplicate or invalid disposition.');
    if (
      format &&
      (v.disposition === 'confirmed' ? !['high', 'medium', 'low'].includes(v.severity) : v.severity !== null)
    )
      throw new InvalidReview('Each confirmed finding needs an independently verified severity.');
    return {
      finding: v.finding,
      disposition: v.disposition,
      reason: v.reason.trim(),
      ...(format ? { severity: v.severity } : {})
    };
  });
}
export function checkedPriority(input: unknown, expected: string[]): string[] {
  if (
    !Array.isArray(input) ||
    input.length !== expected.length ||
    new Set(input).size !== expected.length ||
    input.some((id) => !expected.includes(id))
  )
    throw new InvalidReview('The report must account for exactly the confirmed findings.');
  return input;
}
export function checkedReport(
  input: unknown,
  summary: unknown,
  confirmed: { id: string; severity: Finding['severity'] }[]
): ReviewReport {
  if (
    !Array.isArray(input) ||
    input.length > confirmed.length ||
    typeof summary !== 'string' ||
    !summary.trim() ||
    summary.length > 2000
  )
    throw new InvalidReview('The report needs a summary and an issue for each distinct confirmed defect.');
  const rank = { high: 0, medium: 1, low: 2 };
  const levels = new Map(confirmed.map((e) => [e.id, rank[e.severity]]));
  const issues = input.map((group) => {
    if (
      !group ||
      !Array.isArray(group.findings) ||
      !group.findings.length ||
      group.findings.length > confirmed.length ||
      group.findings.some((id: unknown) => typeof id !== 'string' || !levels.has(id)) ||
      !detail(group.fix)
    )
      throw new InvalidReview('Each issue needs its confirmed source IDs and a proposed fix.');
    return { findings: group.findings as string[], fix: group.fix.trim() as string };
  });
  checkedPriority(
    issues.flatMap((g) => g.findings),
    confirmed.map((e) => e.id)
  );
  const severity = (g: (typeof issues)[number]) => Math.min(...g.findings.map((id) => levels.get(id)!));
  return { summary: summary.trim(), issues: issues.sort((a, b) => severity(a) - severity(b)) };
}
