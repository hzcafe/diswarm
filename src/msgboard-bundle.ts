import { temporaryDirectory } from './temporary-directory.js';
import { sha256Hex } from './digest.js';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { writeHashedStream } from './bounded-stream.js';
import { crc32 } from 'node:zlib';
import { openPromise, type Entry, type ZipFile } from 'yauzl';
import { bundleCounts, channelManifest, digestPattern, historyCapacity, historyLimits, requireValid, type ChannelManifest } from './msgboard-manifest.js';
export {
  archiveThreads, bundleCounts, channelManifest, historyCapacity, historyLimits, linkedFiles, storageFileId, type ChannelManifest,
} from './msgboard-manifest.js';

const intake = (dir: string, forum: string) => join(dir, 'board', 'history', forum);
export function bundleDirectory(dir: string, forum: string, digest: string) {
  if (!digestPattern.test(digest)) throw new Error('Supply the 64-character digest from prepare-history.');
  return join(intake(dir, forum), digest);
}
const fileSizes = (m: ChannelManifest) => {
  const sizes = new Map<string, number>();
  for (const f of [...m.attachments, ...m.storage_files]) {
    requireValid(!sizes.has(f.sha256) || sizes.get(f.sha256) === f.size, 'Conflicting size for one checksum.');
    sizes.set(f.sha256, f.size);
  }
  return sizes;
};
const missingFile = (error: unknown) => error instanceof Error && 'code' in error && error.code === 'ENOENT';
const unavailableBundle = 'The prepared history bundle or one of its files is unavailable.';

export async function verifyHistoryFile(path: string, sha: string, expected: number) {
  const sum = createHash('sha256');
  let size = 0;
  try {
    for await (const chunk of createReadStream(path)) {
      size += chunk.length;
      requireValid(size <= expected, 'A stored file grew.');
      sum.update(chunk);
    }
  } catch (error) {
    if (missingFile(error)) throw new Error(unavailableBundle, { cause: error });
    throw error;
  }
  requireValid(size === expected && sum.digest('hex') === sha, 'A stored file changed.');
}
export async function readBundleManifest(dir: string, forum: string, digest: string) {
  const path = bundleDirectory(dir, forum, digest);
  try {
    const stored = await readFile(join(path, 'manifest.json'));
    requireValid(sha256Hex(stored) === digest, 'The prepared manifest changed.');
    return channelManifest(JSON.parse(stored.toString('utf8')));
  } catch (error) {
    if (missingFile(error)) throw new Error(unavailableBundle, { cause: error });
    throw error;
  }
}

export async function readBundle(dir: string, forum: string, digest: string) {
  const m = await readBundleManifest(dir, forum, digest);
  for (const [sha, expected] of fileSizes(m))
    {await verifyHistoryFile(join(bundleDirectory(dir, forum, digest), sha), sha, expected);}
  return m;
}

interface Unpacked { scratch: string; actual: Map<string, number>; total: number; manifestBytes?: Buffer }

async function unpackEntry(zip: ZipFile, entry: Entry, unpacked: Unpacked) {
  const name = entry.fileName;
  const isManifest = name === 'manifest.json';
  requireValid(isManifest || /^blobs\/[a-f0-9]{64}$/.test(name), 'Unexpected ZIP member.');
  requireValid(!unpacked.actual.has(name), 'Duplicate ZIP member.');
  unpacked.total += entry.uncompressedSize;
  requireValid(
    unpacked.total <= historyCapacity && (!isManifest || entry.uncompressedSize <= historyLimits.manifestBytes),
    'Expanded ZIP is too large.'
  );
  unpacked.actual.set(name, entry.uncompressedSize);
  const src = await zip.openReadStreamPromise(entry);
  const chunks: Buffer[] = [];
  let crc = 0;
  const target = join(unpacked.scratch, isManifest ? 'manifest.json' : name.slice(6));
  const { size, sha } = await writeHashedStream(src, createWriteStream(target, { flags: 'wx', mode: 0o600 }),
    { limit: entry.uncompressedSize, tooLarge: 'ZIP member exceeds its declared size.', observe: chunk => {
      crc = crc32(chunk, crc);
      if (isManifest) chunks.push(chunk);
    } });
  requireValid(size === entry.uncompressedSize && crc === entry.crc32, 'ZIP member integrity check failed.');
  if (isManifest) unpacked.manifestBytes = Buffer.concat(chunks, size);
  else requireValid(sha === name.slice(6), 'File checksum differs from its name.');
}

async function unpackZip(source: string, scratch: string): Promise<Unpacked> {
  const zip = await openPromise(source, { strictFileNames: true, autoClose: false });
  const unpacked: Unpacked = { scratch, actual: new Map(), total: 0 };
  try {
    requireValid(zip.entryCount <= historyLimits.files + 1, 'Too many ZIP members.');
    for await (const entry of zip.eachEntry()) await unpackEntry(zip, entry, unpacked);
  } finally {
    zip.close();
  }
  return unpacked;
}

export async function prepareHistory(dir: string, forum: string, source: string) {
  const parent = intake(dir, forum);
  const upload = await stat(source);
  requireValid(upload.isFile() && upload.size <= historyCapacity, 'Use a regular ZIP file of up to 512 MiB.');
  await mkdir(parent, { recursive: true, mode: 0o700 });
  await using scratch = await temporaryDirectory(join(parent, '.prepare-'));
  const { actual, manifestBytes } = await unpackZip(source, scratch.path);
  requireValid(manifestBytes, 'Missing manifest.');
  const m = channelManifest(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(manifestBytes)));
  const sizes = fileSizes(m);
  requireValid(actual.size === sizes.size + 1, 'ZIP contents differ from the manifest.');
  for (const [sha, size] of sizes)
    {requireValid(actual.get('blobs/' + sha) === size, 'Missing file or incorrect length.');}
  // The schema emits object keys in declaration order, so this ID is independent of ZIP compression, JSON spacing and key order.
  const json = JSON.stringify(m);
  const digest = sha256Hex(json);
  await writeFile(join(scratch.path, 'manifest.json'), json, { mode: 0o600 });
  if (!await scratch.publish(bundleDirectory(dir, forum, digest))) await readBundle(dir, forum, digest);
  return { digest, source: m.source, counts: bundleCounts(m) };
}
