import { expect, test } from 'bun:test';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Glob } from 'bun';
import ts from 'typescript';
import { temporaryDirectory } from '../src/temporary-directory.js';
import { baselinePath, lintCounts, updateBaseline } from '../scripts/lint.js';

// After fixing findings, rerecord the counts with `bun scripts/lint.ts --update`.
test('lint findings equal the recorded baseline, which only goes down', async () => {
  expect(await lintCounts()).toEqual(await Bun.file(baselinePath).json());
}, 60_000);

test('updating the lint baseline reports each increase and records fixes after a retry', async () => {
  await using dir = await temporaryDirectory(join(tmpdir(), 'diswarm-lint-test-'));
  const path = join(dir.path, 'baseline.json'); const baseline = { complexity: 3, assertions: 1 };
  await Bun.write(path, JSON.stringify(baseline));
  await expect(updateBaseline(path, { complexity: 1, assertions: 2, casts: 1 }))
    .rejects.toThrow('assertions: 1 → 2\ncasts: 0 → 1');
  expect(await Bun.file(path).json()).toEqual(baseline);
  await updateBaseline(path, { complexity: 1 });
  expect(await Bun.file(path).json()).toEqual({ complexity: 1 });
});

const parse = async (path: string) => ts.createSourceFile(path, await Bun.file(path).text(), ts.ScriptTarget.Latest, true);
const walk = (node: ts.Node, visit: (node: ts.Node) => void): void => {
  visit(node);
  ts.forEachChild(node, child => walk(child, visit));
};
const aliasesIn = (node: ts.Node) => {
  const aliases = new Map<string, ts.TypeNode>();
  walk(node, child => { if (ts.isTypeAliasDeclaration(child)) aliases.set(child.name.text, child.type); });
  return aliases;
};

// A rest parameter typed as a fixed tuple is a positional list under another name; a variadic tail is a real rest.
test('no parameter collects a fixed list through a rest tuple', async () => {
  const files = await Promise.all(['src', 'scripts'].flatMap(dir => [...new Glob(dir + '/**/*.ts').scanSync('.')]).map(parse));
  const everywhere = new Map(files.flatMap(file => [...aliasesIn(file)]));
  const found = files.flatMap(file => {
    const local = aliasesIn(file);
    const fixedTuple = (type: ts.TypeNode | undefined, depth = 0): boolean => {
      if (!type || depth > 5) return false;
      if (ts.isTupleTypeNode(type)) {
        return type.elements.every(e => ts.isRestTypeNode(e) ? fixedTuple(e.type, depth + 1)
          : !(ts.isNamedTupleMember(e) && e.dotDotDotToken));
      }
      if (!ts.isTypeReferenceNode(type)) return false;
      const name = (ts.isQualifiedName(type.typeName) ? type.typeName.right : type.typeName).text;
      return fixedTuple(local.get(name) ?? everywhere.get(name), depth + 1);
    };
    const lines: string[] = [];
    walk(file, node => {
      if (ts.isParameter(node) && node.dotDotDotToken && fixedTuple(node.type)) {
        lines.push(`${file.fileName}:${file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1}`);
      }
    });
    return lines;
  });
  expect(found).toEqual([]);
});
