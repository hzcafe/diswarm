import { expect, test } from 'bun:test';
import { Glob } from 'bun';
import ts from 'typescript';
import { lintCounts } from '../scripts/lint.js';

test('the linter reports no findings', async () => {
  expect(await lintCounts()).toEqual({});
}, 60_000);

const disables = async (path: string) =>
  (await Bun.file(path).text()).split('\n').flatMap((line, index) => /(?:oxlint|eslint)-disable/.test(line) ? [path + ':' + (index + 1)] : []);

test('no source file turns a lint rule off with a comment', async () => {
  const found: string[] = [];
  for (const root of ['src', 'scripts', 'test']) {
    for await (const path of new Glob(root + '/**/*.{ts,cjs,js}').scan('.')) if (path !== 'test/lint.test.ts') found.push(...await disables(path));
  }
  expect(found).toEqual([]);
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
