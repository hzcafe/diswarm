// Strict lint with a ratchet. `bun scripts/lint.ts` prints findings per rule; `--update` records them in lint-baseline.json.
import { open, rename, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

type Diagnostic = { code: string; filename: string };
export const baselinePath = new URL('../lint-baseline.json', import.meta.url).pathname;

/** Findings of the rules in .oxlintrc.json, counted per top directory and rule. */
export async function lintCounts(): Promise<Record<string, number>> {
  // oxlint cuts piped output short when it exits, so the report goes through a file.
  const report = join(tmpdir(), `diswarm-lint-${process.pid}.json`);
  await Bun.spawn(['bun', '--bun', 'x', 'oxlint', '--type-aware', 'src', 'scripts', 'test', '-f', 'json'],
    { cwd: new URL('..', import.meta.url).pathname, stdout: Bun.file(report), stderr: 'ignore' }).exited;
  const { diagnostics } = await Bun.file(report).json() as { diagnostics: Diagnostic[] };
  await Bun.file(report).delete();
  const counts: Record<string, number> = {};
  for (const { code, filename } of diagnostics) {
    const key = filename.split('/')[0] + ' ' + code;
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return Object.fromEntries(Object.entries(counts).toSorted(([a], [b]) => a.localeCompare(b)));
}

export async function updateBaseline(path: string, counts: Record<string, number>) {
  const pending = path + '.tmp';
  await using output = await open(pending, 'wx');
  try {
    const previous: Record<string, number> = await Bun.file(path).json();
    const increases = Object.entries(counts).flatMap(([rule, count]) => {
      const limit = previous[rule] ?? 0;
      return count > limit ? [`${rule}: ${limit} → ${count}`] : [];
    });
    if (increases.length) throw new Error('Lint findings increased. Fix these before updating the baseline:\n' + increases.join('\n'));
    await output.writeFile(JSON.stringify(counts, null, 2) + '\n');
    await rename(pending, path);
  } catch (error) {
    await unlink(pending);
    throw error;
  }
}

if (import.meta.main) {
  const counts = await lintCounts();
  if (process.argv.includes('--update')) await updateBaseline(baselinePath, counts);
  console.log(JSON.stringify(counts, null, 2), '\ntotal', Object.values(counts).reduce((a, b) => a + b, 0));
}
