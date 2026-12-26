import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gitBytes, stagedDiff, textLimit } from './forum-text.js';

type Edit = { path: string; text: string | null };
export type Source = Edit & { mode: string; oid?: string };
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
// A SHA-256 object name plus the mode or blob type, size and delimiters.
const headerBytes = 80;

// Git emits a header, the exact blob bytes and one separator, even for an empty file.
function readBlobs(bytes: Buffer, present: Source[], remaining: number) {
  let offset = 0;
  for (const file of present) {
    const line = bytes.indexOf(10, offset);
    const header = /^([a-f0-9]+) blob (\d+)$/.exec(bytes.toString('ascii', offset, line));
    if (!header || header[1] !== file.oid) throw new Error('Unexpected Git blob.');
    const end = line + 1 + Number(header[2]);
    if (bytes[end] !== 10) throw new Error('Incomplete Git blob.');
    const blob = bytes.subarray(line + 1, end);
    remaining -= blob.length;
    if (remaining < 0) throw new Error('Work input exceeds 64 KiB. Use checkout.');
    if (blob.includes(0)) throw new Error('Use checkout for binary files.');
    file.text = utf8.decode(blob);
    offset = end + 1;
  }
  if (offset !== bytes.length) throw new Error('Unexpected Git output.');
}

// A selected path can be a symlink, and the operator's checkout can contain private edits.
export async function sources(cwd: string, paths: string[]) {
  const files = new Map<string, Source>(paths.map(path => [path, { path, mode: '100644', text: null }]));
  const present: Source[] = [];
  const size = paths.reduce((total, path) => total + Buffer.byteLength(path), 0);
  if (size > textLimit) throw new Error('Work input exceeds 64 KiB. Use checkout.');
  const rows = await gitBytes(cwd, ['ls-tree', '-z', 'HEAD', '--', ...paths], undefined, size + headerBytes * paths.length);
  for (const row of utf8.decode(rows).split('\0')) {
    if (!row) continue;
    const [, mode, oid, path] = /^(100644|100755) blob ([a-f0-9]+)\t([^\0]+)$/.exec(row) ?? [];
    const file = path && files.get(path);
    if (!file || !mode || !oid) throw new Error('Select regular files for automatic work.');
    file.mode = mode;
    file.oid = oid;
    present.push(file);
  }
  if (present.length) {
    const input = present.map(file => file.oid + '\n').join('');
    const bytes = await gitBytes(cwd, ['cat-file', '--batch'], input, textLimit + headerBytes * present.length);
    readBlobs(bytes, present, textLimit - size);
  }
  return files;
}

async function additions(cwd: string, updates: Array<{ file: Source; temp: string }>) {
  if (!updates.length) return [];
  const input = updates.map(({ temp }) => temp + '\n').join('');
  const hashes = await gitBytes(cwd, ['hash-object', '-w', '--no-filters', '--stdin-paths'], input, updates.length * 65);
  const ids = hashes.toString().trimEnd().split('\n');
  if (ids.length !== updates.length) throw new Error('Incomplete Git hashes.');
  return updates.map(({ file }, i) => file.mode + ' ' + ids[i] + '\t' + file.path + '\0');
}

export async function stage(cwd: string, files: Map<string, Source>, edits: Edit[]) {
  const changed = new Set<string>();
  const removals: string[] = []; const updates = [];
  for (const { path, text } of edits) {
    const file = files.get(path);
    if (!file || changed.has(path)) throw new Error('Unselected or repeated work path.');
    changed.add(path);
    if (text === null) {
      if (!file.oid) throw new Error('Cannot remove an absent file.');
      removals.push('0 ' + '0'.repeat(file.oid.length) + '\t' + path + '\0');
      continue;
    }
    if (text.includes('\0') || Buffer.from(text).toString() !== text) throw new Error('Use checkout for non-text edits.');
    const temp = join('.git', 'diswarm-' + crypto.randomUUID());
    await writeFile(join(cwd, temp), text, { flag: 'wx', mode: 0o600 });
    updates.push({ file, temp });
  }
  const index = removals.concat(await additions(cwd, updates));
  await gitBytes(cwd, ['update-index', '-z', '--index-info'], index.join(''));
  return changed;
}

export async function patch(cwd: string, files: Map<string, Source>, edits: Edit[]) {
  const changed = await stage(cwd, files, edits);
  const names = await gitBytes(cwd, ['diff', '--cached', '--no-renames', '--name-only', '-z', 'HEAD', '--']);
  if (names.toString().split('\0').some(path => path && !changed.has(path))) throw new Error('Unexpected change outside work paths.');
  const bytes = await stagedDiff(cwd);
  if (!bytes.length || bytes.includes('\nGIT binary patch\n')) throw new Error('Expected a nonempty text patch.');
  return bytes;
}
