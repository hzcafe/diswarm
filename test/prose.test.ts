import { expect, test } from 'bun:test';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { ruleChecks, tiers } from '../scripts/verify.js';

/**
 * A rule holds only where a machine checks it. These checks keep rules out of prose: a comment or an
 * agent instruction that lays one down fails here, and the fix is a type, a lint or a test.
 */
const root = join(import.meta.dir, '..');
const read = (path: string) => readFileSync(join(root, path), 'utf8');
const sources = ['src', 'scripts', 'test'].flatMap(dir => readdirSync(join(root, dir)).filter(name => name.endsWith('.ts')).map(name => dir + '/' + name)).toSorted();

/** The words with which prose lays down a rule. A reason ("because", "so that", "otherwise") is free to use. */
const ruleWords = /\b(must|never|always|cannot|can't|do not|don't|should|shall|ensures?|make sure|ha(?:s|ve) to|invariant|in sync)\b/i;

/** Every comment in a TypeScript file, with the line it starts on. */
function comments(path: string): Array<{ line: number; text: string }> {
  const text = read(path); const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const found = new Map<number, number>();
  const note = (start: number, end: number) => void found.set(start, end);
  const walk = (node: ts.Node): void => {
    ts.forEachLeadingCommentRange(text, node.getFullStart(), note);
    ts.forEachTrailingCommentRange(text, node.getEnd(), note);
    node.getChildren(file).forEach(walk);
  };
  walk(file);
  return [...found].toSorted((a, b) => a[0] - b[0]).map(([start, end]) => ({ line: file.getLineAndCharacterOfPosition(start).line + 1, text: text.slice(start, end) }));
}
const advice = 'Put the rule in a type, a lint or a test whose title says it. Then delete the prose, or cut it down to the reason no check can assert.';

test('no comment states a rule: rules live in types, lints and tests', () => {
  const stated = sources.flatMap(path => comments(path).flatMap(comment => {
    const word = ruleWords.exec(comment.text)?.[0];
    return word ? [`${path}:${comment.line} states a rule in a comment ("${word}")`] : [];
  }));
  expect(stated.length ? [...stated, advice] : []).toEqual([]);
});

test('the instructions agents load state no rule either', () => {
  const stated = ['AGENTS.md', 'CLAUDE.md'].filter(path => existsSync(join(root, path))).flatMap(path => read(path).split('\n').flatMap((line, index) => {
    const word = ruleWords.exec(line)?.[0];
    return word ? [`${path}:${index + 1} states a rule ("${word}")`] : [];
  }));
  expect(stated.length ? [...stated, advice] : []).toEqual([]);
});

test('CI verifies a change only through the verify command, with tiers that exist', () => {
  const workflow = read('.github/workflows/ci.yml');
  const steps = [...workflow.matchAll(/^\s*- run: (.+)$/gm)].map(match => match[1]!.trim()).filter(step => step !== '|');
  const verified = steps.filter(step => step !== 'bun install --frozen-lockfile');
  expect(verified.length).toBeGreaterThan(0);
  for (const step of verified) {
    const tier = /^bun run verify (\w+)( \$\{\{ matrix\.target \}\})?$/.exec(step)?.[1];
    expect([step, tier !== undefined && tier in tiers]).toEqual([step, true]);
  }
  // The one multi-line script is the release publication, which verifies nothing.
  expect(workflow.match(/^\s*run: \|$/gm)).toHaveLength(1);
  expect(JSON.parse(read('package.json')).scripts.verify).toBe('bun scripts/verify.ts');
  for (const check of ruleChecks) expect([check, existsSync(join(root, check))]).toEqual([check, true]);
});

test('tests run on fakes: none imports a real agent connection, and a request to another machine fails the test', async () => {
  // The entry points that start a real Claude process or find the real Codex daemon.
  const live = /\b(claudeSdkPort|claudeWorkerSdk|claudeSdkModule|defaultSocket)\b/;
  const importing = sources.filter(path => path.startsWith('test/') && path !== 'test/prose.test.ts' && live.test(read(path)));
  expect(importing).toEqual([]);
  expect(read('bunfig.toml')).toContain('preload = ["./test/no-network.ts"]');
  await expect((async () => fetch('https://discord.com/api/v10/gateway'))()).rejects.toThrow('A test tried to reach discord.com');
});
