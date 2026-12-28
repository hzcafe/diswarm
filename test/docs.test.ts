import { tiers } from '../scripts/verify.js';
import { expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { readConfig } from '../src/config.js';

/**
 * Prose drifts because nothing runs it. These checks make every markdown file in the repo
 * answerable to the code: what it links, names, runs or configures exists, and the text an
 * agent loads on every turn stays small.
 */
const root = resolve(import.meta.dir, '..');
const markdown = ['README.md', 'AGENTS.md', 'CLAUDE.md', ...(existsSync(join(root, 'docs')) ? readdirSync(join(root, 'docs')).filter(n => n.endsWith('.md')).map(n => 'docs/' + n) : [])]
  .filter(path => existsSync(join(root, path)));
const text = (path: string) => readFileSync(join(root, path), 'utf8');
const sources = ['src', 'test', 'scripts', 'scripts/live'].flatMap(dir => readdirSync(join(root, dir)).filter(n => /\.(ts|cjs|py|sh)$/.test(n)).map(n => readFileSync(join(root, dir, n), 'utf8')))
  .concat(['package.json', 'diswarm.config.example.json', '.env.example', 'deploy/diswarm.service', '.github/workflows/ci.yml'].map(p => readFileSync(join(root, p), 'utf8'))).join('\n');
const prose = (body: string) => body.replace(/```[\s\S]*?```/g, '');
const slug = (heading: string) => heading.toLowerCase().replace(/`/g, '').replace(/[^\p{L}\p{N}\s-]/gu, '').trim().replace(/\s/g, '-');
const anchors = (path: string) => new Set([...text(path).matchAll(/^#{1,6}\s+(.+)$/gm)].map(m => slug(m[1]!)));

/** Root instructions load into every agent turn. The README and guides are for people, and reach an agent only when it opens them. */
// The root budget was set after an ablation on 2026-12-07: 1.1 MB of design docs scored no better than a
// 766-byte root file on two real tasks, so growth there needs evidence, not just a larger number.
const budget = { 'AGENTS.md': 1500, 'CLAUDE.md': 200, each: 12_000, guides: 32_000 };

test('agent-facing text stays within its size budget, and each guide stays readable in one sitting', () => {
  const sizes = Object.fromEntries(markdown.map(path => [path, statSync(join(root, path)).size]));
  const limits: Partial<Record<string, number>> = budget;
  const over = Object.entries(sizes).filter(([path, size]) => size > (limits[path] ?? budget.each));
  expect(over).toEqual([]);
  const guides = Object.entries(sizes).filter(([path]) => !(path in budget)).reduce((total, [, size]) => total + size, 0);
  expect(guides).toBeLessThanOrEqual(budget.guides);
});

test('every relative link and anchor in the docs resolves', () => {
  const broken: string[] = [];
  for (const path of markdown) {
    for (const [, target] of prose(text(path)).matchAll(/\]\(([^)\s]+)\)/g)) {
      if (/^(https?:|mailto:)/.test(target!)) continue;
      const [file, anchor] = target!.split('#');
      const linked = file ? join(dirname(path), file) : path;
      if (!existsSync(join(root, linked))) broken.push(path + ' → ' + target);
      else if (anchor && linked.endsWith('.md') && !anchors(linked).has(anchor)) broken.push(path + ' → ' + target);
    }
    for (const [, imported] of text(path).matchAll(/^@(\S+)$/gm)) if (!existsSync(join(root, dirname(path), imported!))) broken.push(path + ' imports ' + imported);
  }
  expect(broken).toEqual([]);
});

const missingCode = (path: string, token: string, missing: string[]) => {
  // A repository path.
  if (/^(src|test|scripts|deploy|docs)\/[\w./-]+$/.test(token) || /^[\w.-]+\.(json|example|md|service)$/.test(token)) {
    // A file the operator creates, such as their own config, is named in the code that reads it.
    if (!existsSync(join(root, token)) && !existsSync(join(root, 'deploy', token)) && !sources.includes(token)) missing.push(path + ': file ' + token);
  // A dotted or camelCase identifier, or an environment variable: a config key, type or function.
  } else if (/^[A-Za-z_][\w]*(\.[A-Za-z_]\w*)*$/.test(token) && (/[a-z][A-Z]/.test(token) || /^[A-Z][A-Z0-9]+_[A-Z0-9_]+$/.test(token))) {
    for (const part of token.split('.')) if (!new RegExp('\\b' + part + '\\b').test(sources)) missing.push(path + ': identifier ' + token);
  }
};

const missingSlashCommand = (options: { path: string; words: string; subcommands: Set<string>; missing: string[] }) => {
  const { path, words, subcommands, missing } = options;
  for (const word of words.trim().split(' ')) {
    // A sentence may continue after the command, so stop at the first word that is not a subcommand.
    if (subcommands.has(word)) continue;
    if (word === words.trim().split(' ')[0]) missing.push(path + ': command /diswarm ' + word);
    return;
  }
};

const missingNames = (path: string, subcommands: Set<string>, missing: string[]) => {
  const body = text(path);
  for (const [, code] of body.matchAll(/`([^`\n]+)`/g)) missingCode(path, code!.trim(), missing);
  for (const [, words] of body.matchAll(/(?<![.\w])\/diswarm((?: [a-z][a-z-]*){1,3})\b/g)) missingSlashCommand({ path, words: words!, subcommands, missing });
  for (const [, command] of body.matchAll(/`(?:diswarm|bun src\/cli\.ts) ([a-z][a-z-]*)\b[^`]*`/g)) {
    if (!new RegExp("command === '" + command + "'|\\['" + command + "', \\w+\\]").test(sources)) missing.push(path + ': CLI command ' + command);
  }
  for (const [, script, argument] of body.matchAll(/`bun run ([\w:-]+)(?: (\w+))?`/g)) {
    const name = script!;
    if (!(name in JSON.parse(text('package.json')).scripts)) missing.push(path + ': package script ' + script);
    if (script === 'verify' && argument && !(argument in tiers)) missing.push(path + ': verify tier ' + argument);
  }
};

test('every file, identifier, command and environment variable the docs name exists in the code', () => {
  const missing: string[] = [];
  // A command is declared by name on a builder, or as a key of a command table whose entry starts with its description.
  const subcommands = new Set([...sources.matchAll(/setName\('([a-z-]+)'\)/g), ...sources.matchAll(/^\s+'?([a-z-]+)'?: \['/gm)].map(m => m[1]!));
  for (const path of markdown) missingNames(path, subcommands, missing);
  expect([...new Set(missing)]).toEqual([]);
});

test('every configuration example in the docs is a valid configuration', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'diswarm-docs-'));
  try {
    const examples = markdown.flatMap(path => [...text(path).matchAll(/```json\n([\s\S]*?)```/g)].map(m => ({ path, json: m[1]! })))
      .filter(e => e.json.includes('"guildId"'));
    for (const { path, json } of examples) {
      const file = join(dir, 'config.json');
      writeFileSync(file, json);
      // `readConfig` throws with the offending key; name the document so the failure is actionable.
      await readConfig(file).catch(error => { throw new Error(path + ': ' + (error instanceof Error ? error.message : error)); });
    }
    writeFileSync(join(dir, 'example.json'), text('diswarm.config.example.json').replace(/"YOUR_[A-Z_]+"/g, '"100000000000000001"').replace('"/absolute/path/to/your/project"', JSON.stringify(dir)));
    await readConfig(join(dir, 'example.json'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
