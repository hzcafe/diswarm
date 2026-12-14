// Strict lint with a ratchet. `bun scripts/lint.ts` prints findings per rule; `--update` records them in lint-baseline.json.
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
  return Object.fromEntries(Object.entries(counts).sort(([a], [b]) => a.localeCompare(b)));
}

if (import.meta.main) {
  const counts = await lintCounts();
  if (process.argv.includes('--update')) await Bun.write(baselinePath, JSON.stringify(counts, null, 2) + '\n');
  console.log(JSON.stringify(counts, null, 2), '\ntotal', Object.values(counts).reduce((a, b) => a + b, 0));
}
