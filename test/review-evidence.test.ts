import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  checkedFindings,
  checkedPriority,
  checkedReport,
  checkedVerdicts,
  reviewAreas,
  reviewInputFile,
  reviewSchema
} from '../src/review-evidence.js';
import { prepareWorkerCheckout } from '../src/swarm-provider.js';

const gitIn = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();

test('verifier reports preserve legacy receipts and require severity only on confirmed findings in format 2', () => {
  const legacy = { finding: 1, disposition: 'confirmed', reason: 'The line matches.' } as const;
  const confirmed = { ...legacy, severity: 'high' } as const;
  const rejected = { finding: 2, disposition: 'rejected', reason: 'Different path.', severity: null } as const;
  expect(checkedVerdicts([confirmed], 1)).toEqual([legacy]);
  expect(checkedVerdicts([rejected, confirmed], 2, 2)).toEqual([confirmed, rejected]);
  for (const invalid of [legacy, { ...legacy, severity: null }, { ...rejected, finding: 1, severity: 'low' }])
    {expect(() => checkedVerdicts([invalid], 1, 2)).toThrow();}

  const wire = new AjvJsonSchemaValidator();
  const accepts = (format: 2 | undefined, verdicts: unknown[]) =>
    wire.getValidator(reviewSchema('verify', format))({ status: 'completed', summary: 'Checked.', verdicts }).valid;
  expect(accepts(undefined, [legacy])).toBe(true);
  expect(accepts(2, [confirmed, rejected])).toBe(true);
  expect(accepts(2, [legacy])).toBe(false);
  expect(accepts(2, [{ ...rejected, severity: 'high' }])).toBe(false);
});

test('report grouping covers all confirmed citations exactly once and follows the verified severities', () => {
  const confirmed = [
    { id: '1.1', severity: 'low' },
    { id: '2.1', severity: 'medium' },
    { id: '3.1', severity: 'high' }
  ] as const;
  const groups = [
    { findings: ['1.1'], fix: 'Clarify the name.' },
    { findings: ['2.1', '3.1'], fix: 'Remove the duplicate count.' }
  ];
  expect(checkedReport(groups, 'Two issues.', [...confirmed]).issues).toEqual([groups[1]!, groups[0]!]);
  for (const bad of [
    [groups[1]],
    [{ findings: ['1.1', '1.1', '3.1'], fix: 'A fix.' }],
    [...groups, { findings: ['4.1'], fix: 'Not confirmed.' }],
    [{ findings: [], fix: 'Missing source.' }]
  ]) {
    expect(() => checkedReport(bad, 'Report', [...confirmed])).toThrow();
  }
  expect(checkedReport([], 'No confirmed findings.', []).issues).toEqual([]);
  expect(() =>
    checkedVerdicts([{ finding: 1, disposition: 'confirmed', severity: null, reason: 'Confirmed.' }], 1, 2)
  ).toThrow();
});

test('review coverage matches the pinned Git tree including empty, dot-only, wide and non-UTF8 trees', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dx-review-tree-'));
    const repo = join(root, 'seed');
  mkdirSync(repo);
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args]);
  const commit = () => {
    git('add', '--all');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', 'commit', '-qm', 'seed', '--allow-empty');
    return git('rev-parse', 'HEAD').toString().trim();
  };
  try {
    git('init', '-q', '--template=');
    expect(await reviewAreas(repo, commit(), 5)).toEqual([[]]);
    mkdirSync(join(repo, '.github', 'workflows'), { recursive: true });
    writeFileSync(join(repo, '.github', 'workflows', 'check.yml'), 'one\ntwo');
    const dot = commit();
    expect((await reviewAreas(repo, dot, 10)).flat().map((f) => f.path)).toEqual(['.github/workflows/check.yml']);
    for (let n = 0; n < 75; n++) {
      mkdirSync(join(repo, 'area-' + n));
      writeFileSync(join(repo, 'area-' + n, 'readme'), 'text');
    }
    writeFileSync(Buffer.concat([Buffer.from(repo + '/odd\nname-'), Buffer.from([0xff])]), 'odd');
    symlinkSync('/does-not-exist-dx-fixture', join(repo, 'link'));
    const revision = commit();
      const groups = await reviewAreas(repo, revision, 4);
      const files = groups.flat();
    expect(groups.length).toBe(4);
    expect(
      Buffer.concat(
        files.flatMap((f) => [f.rawPath ? Buffer.from(f.rawPath, 'hex') : Buffer.from(f.path), Buffer.from([0])])
      )
    ).toEqual(git('ls-tree', '--name-only', '-rz', revision));
    expect(new Set(files.map((f) => f.id)).size).toBe(78);
    const spec = { id: 'worker', repository: repo, cwd: join(root, 'work'), revision, readOnly: true as const };
    const packet = JSON.stringify(files);
    expect(await prepareWorkerCheckout(spec, { reviewInput: packet })).toBe(revision);
    const cite = {
      file: files[0]!.id,
      line: 2,
      severity: 'low' as const,
      observation: 'Check the last line',
      evidence: 'two'
    };
    expect(await checkedFindings([cite], files, spec)).toEqual([cite]);
    await expect(checkedFindings([{ ...cite, line: 3 }], files, spec)).rejects.toThrow('outside');
    await expect(checkedFindings([cite], [], spec)).rejects.toThrow('citation');
    expect(() => checkedVerdicts([{ finding: 1, disposition: 'duplicate', reason: 'Same observation' }], 2)).toThrow();
    expect(() => checkedPriority(['1.1', '1.1'], ['1.1', '2.1'])).toThrow();
    const input = join(spec.cwd, reviewInputFile);
    chmodSync(input, 0o600);
    writeFileSync(input, 'modified');
    await expect(prepareWorkerCheckout(spec, { reviewInput: packet })).rejects.toThrow('input changed');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('review evidence leaves a new worker tree clean and reopens legacy evidence at its original location', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dx-review-patch-'));
  try {
    const repository = join(root, 'seed');
    mkdirSync(repository);
    gitIn(repository, 'init', '--quiet', '--template=');
    writeFileSync(join(repository, 'receipt.txt'), 'first\n');
    gitIn(repository, 'add', 'receipt.txt');
    gitIn(repository, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', 'commit', '-qm', 'base');
    const revision = gitIn(repository, 'rev-parse', 'HEAD');
    writeFileSync(join(repository, 'receipt.txt'), 'revised\n');
    const data = execFileSync('git', ['-C', repository, 'diff', '--binary']);
      const hash = Bun.SHA256.hash(data, 'hex');
    for (const metadata of [true, false]) {
      const id = metadata ? 'new' : 'legacy';
        const cwd = join(root, id);
      const spec = { id, cwd, repository, revision, ...(metadata ? { reviewInMetadata: true as const } : {}) };
      await prepareWorkerCheckout(spec, { candidate: { data, hash } });
      const path = metadata ? `.git/review-${hash}.patch.txt` : `review-${hash}.patch.txt`;
      expect(gitIn(cwd, 'ls-files', '--others')).toBe(metadata ? '' : path);
      expect(await prepareWorkerCheckout(spec, { candidate: { data, hash } })).toBe(revision);
      gitIn(cwd, 'apply', '--check', path);
      chmodSync(join(cwd, path), 0o600);
      writeFileSync(join(cwd, path), Buffer.alloc(data.length));
      await expect(prepareWorkerCheckout(spec, { candidate: { data, hash } })).rejects.toThrow('evidence changed');
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
