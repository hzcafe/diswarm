import { sha256Hex, sha256Json } from './digest.js';
import type { Database } from 'bun:sqlite';
import { z } from 'zod';
import type { Artifact } from './types.js';

export const snowflake = (v: unknown): v is string => typeof v === 'string' && /^[1-9]\d{0,19}$/.test(v);
export const recordedMessage = (id: unknown, boundary: string): id is string => snowflake(id) && BigInt(id) > BigInt(boundary);
export const discordActor = (actor: string) => /^discord:\d{1,20}$/.test(actor);
export const invalid = (s: string) => new Error('Cannot stage task discussion: ' + s + '.');
export type FileSource = Pick<Artifact, 'name' | 'size' | 'hash' | 'kind'> & { type: string; discordId?: string };
type Annotations = { labels: Record<string, string>; reactions: Record<string, string[]> };
export type Binding = { task: string; post: string; boundary: string; adoption: number };
type CopyOrigin =
  | { direction: 'incoming'; withdrawn?: never; delivery?: never }
  | { direction: 'outgoing'; withdrawn?: true; delivery: { revision: number; generation: number } };
export type RecordedEntry = Binding & Annotations & CopyOrigin & {
  entry: number;
  revision: number;
  recordedAt: number;
  editedAt?: number;
  message: string;
  actor: string;
  replyTo: string | null;
};
export type Entry = RecordedEntry & { text: string; files: FileSource[] };
export type Deferred = { task: string; entry: number; reason: string };
export type DiscussionCopy = RecordedEntry & {
  native: string;
  textSha256: string;
  files: Array<FileSource & { native: string }>;
};
export type Discussion = { copies: DiscussionCopy[]; deferred: Deferred[]; authorTombstones?: true };
export const parkedDiscussion = z.object({
  authorTombstones: z.literal(true).optional(),
  copies: z.array(z.object({
    task: z.string(), post: z.string(), boundary: z.string(), message: z.string(), revision: z.number(),
    files: z.array(z.object({ name: z.string(), hash: z.string(), size: z.number(), type: z.string() }))
  }))
});
export type SavedCopy = z.output<typeof parkedDiscussion>['copies'][number];

export const discussionKey = (forum: string, e: Pick<Entry, 'task' | 'boundary' | 'message' | 'revision'>) =>
  'dx-discussion-' + sha256Json([forum, e.task, e.boundary, e.message, e.revision]);

export function copyLabels(e: RecordedEntry) {
  let prefix = 'discord.';
  for (let n = 1; Object.keys(e.labels).some((label) => label.startsWith(prefix)); n++) prefix = 'discordex.copy' + n + '.';
  return {
    ...e.labels,
    [prefix + 'post']: e.post,
    [prefix + 'message']: e.message,
    [prefix + 'boundary']: e.boundary,
    [prefix + 'entry']: String(e.entry),
    ...(e.replyTo ? { [prefix + 'reply-to']: e.replyTo } : {})
  };
}

export function fileSource({ name, hash, size, kind }: Artifact): FileSource {
  return { name, hash, size, kind, type: 'application/octet-stream' };
}

export function setAnnotation<T>(record: Record<string, T>, name: string, value: T | null) {
  if (value === null) delete record[name];
  else Object.defineProperty(record, name, { value, enumerable: true, configurable: true, writable: true });
}

export function blob(db: Database, f: FileSource) {
  const bytes = db
    .query<{ content: Uint8Array }, [string]>('SELECT content FROM artifact_blobs WHERE hash=?')
    .get(f.hash)?.content;
  if (bytes && (bytes.length !== f.size || sha256Hex(bytes) !== f.hash))
    {throw invalid('retained bytes disagree with the recorded file');}
  return bytes;
}
