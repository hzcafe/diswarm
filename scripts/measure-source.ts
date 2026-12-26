import { execFileSync } from 'node:child_process';
import ts from 'typescript';

// Count physical lines and explicit control-flow decisions in production TypeScript.
const decisions = new Set([
  ts.SyntaxKind.IfStatement, ts.SyntaxKind.ConditionalExpression, ts.SyntaxKind.CaseClause,
  ts.SyntaxKind.ForStatement, ts.SyntaxKind.ForInStatement, ts.SyntaxKind.ForOfStatement,
  ts.SyntaxKind.WhileStatement, ts.SyntaxKind.DoStatement, ts.SyntaxKind.CatchClause,
  ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken,
  ts.SyntaxKind.AmpersandAmpersandEqualsToken, ts.SyntaxKind.BarBarEqualsToken, ts.SyntaxKind.QuestionQuestionEqualsToken,
]);

let files = 0; let lines = 0; let branches = 0;
function count(node: ts.Node) {
  if (decisions.has(node.kind)) branches++;
  ts.forEachChild(node, count);
}
const [revision] = Bun.argv.slice(2);
const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8' });
const tree = revision && git('rev-parse', '--verify', '--end-of-options', revision + '^{tree}').trim();
const paths = tree
  ? git('ls-tree', '-rz', '--name-only', tree, '--', 'src').split('\0').filter(path => path.endsWith('.ts'))
  : new Bun.Glob('src/**/*.ts').scan('.');
for await (const path of paths) {
  const source = tree ? git('show', tree + ':' + path) : await Bun.file(path).text();
  files++;
  lines += source.split('\n').length - Number(source.endsWith('\n') || !source);
  count(ts.createSourceFile(path, source, ts.ScriptTarget.Latest));
}
console.log({ files, lines, branches });
