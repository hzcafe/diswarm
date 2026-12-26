// Strict lint over src, scripts and test. `bun scripts/lint.ts` prints the findings per rule, and exits 1 when there are any.
import { tmpdir } from 'node:os';
import { join } from 'node:path';

type Diagnostic = { code: string; filename: string };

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

if (import.meta.main) {
  const counts = await lintCounts();
  console.log(JSON.stringify(counts, null, 2), '\ntotal', Object.values(counts).reduce((a, b) => a + b, 0));
  if (Object.keys(counts).length) process.exit(1);
}
