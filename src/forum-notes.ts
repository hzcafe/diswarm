import { MessageFlags, Routes } from 'discord.js';
import { resolve } from 'node:path';
import { sha256Hex, sha256Json } from './digest.js';
import type { ForumAgent, RecordView } from './forum-agent.js';
import { attachmentBytes, getPost, postReceipt, type Transport } from './forum-api.js';
import { noteHeader, noteLog, type NoteEntry } from './forum-note-log.js';
import { discordId } from './forum-task.js';
import { decodeNote, maxNoteBytes } from './note-text.js';

type Log = ReturnType<typeof noteLog>;
type Read = () => Promise<RecordView>;
type Options = { version?: string; history?: boolean; file?: string };
type Edit = { author: string; base: string; data: Buffer; digest: string };
const missing = 'Public notes revision unavailable. Check the current post.';

function info({ version, author, digest, bytes, base }: NoteEntry) {
  return { version, author, digest, bytes, base };
}

function select(log: Log, version?: string) {
  if (version === undefined) return log.latest;
  const item = log.revisions.find(r => r.version === version);
  if (!item) throw new Error(missing);
  return item;
}

async function verified(log: Log, revision: NoteEntry, read: Read, current: boolean) {
  const { message, digest } = revision;
  const [file] = message.attachments;
  const body = file ? decodeNote(await attachmentBytes(file, log.thread.id, maxNoteBytes)) : message.content.slice(7);
  if (sha256Hex(body) !== digest) throw new Error('Public notes digest mismatch.');
  const fresh = noteLog(await read());
  const saved = select(fresh, current ? undefined : revision.version);
  if (saved?.fingerprint !== revision.fingerprint) throw current ? conflict(fresh) : new Error(missing);
  return { log: fresh, note: { ...info(revision), body } };
}

export async function readNotes(read: Read, version?: string) {
  const log = noteLog(await read());
  const revision = select(log, version);
  if (revision) return verified(log, revision, read, version === undefined);
  return { log, note: { version: '0', author: undefined, body: '', digest: sha256Hex(''), bytes: 0 } };
}

function prior(log: Log, edit: Edit) {
  return log.revisions.find(r => r.base === edit.base && r.author === edit.author && r.digest === edit.digest);
}

function conflict(log: Log) {
  return new Error('Public notes conflict. Merge with version ' + (log.latest?.version ?? '0') + ' and save again.');
}

function writable(log: Log, edit: Edit) {
  if ((log.latest?.version ?? '0') !== edit.base) throw conflict(log);
  if (!log.latest && log.thread.owner_id !== edit.author) throw new Error('Only the creator can enable public notes.');
  const meta = log.thread.thread_metadata;
  if (!meta || meta.archived || meta.locked) throw new Error('Cannot edit notes in an archived or locked post.');
}

async function send(rest: Transport, log: Log, edit: Edit) {
  const post = log.thread.id;
  const nonce = sha256Json(['notes', post, edit.author, edit.base, edit.digest]).slice(0, 24);
  const files = edit.data.length ? [{ name: 'notes.md', data: edit.data }] : undefined;
  const body = {
    content: files ? noteHeader(edit.digest) : '!notes', nonce, enforce_nonce: true, flags: MessageFlags.SuppressEmbeds,
    message_reference: { message_id: log.latest?.version ?? log.opening, fail_if_not_exists: true },
    allowed_mentions: { parse: [], replied_user: false }
  };
  return rest.post(Routes.channelMessages(post), { body, files })
    .then(result => ({ id: postReceipt.parse(result).id }), (error: unknown) => ({ error }));
}

async function save(rest: Transport, read: Read, edit: Edit) {
  const start = noteLog(await read());
  const previous = prior(start, edit);
  if (previous) return (await verified(start, previous, read, false)).note;
  writable(start, edit);
  const check = start.latest && await verified(start, start.latest, read, true);
  if (check?.note.digest === edit.digest) return check.note;
  const log = check?.log ?? start;
  return publish(rest, read, edit, log);
}

async function checkDestination(rest: Transport, log: Log, edit: Edit) {
  const thread = await getPost(rest, log.thread.id);
  if (thread?.id !== log.thread.id || thread.owner_id !== log.thread.owner_id || thread.guild_id !== log.thread.guild_id ||
      thread.parent_id !== log.thread.parent_id || thread.type !== log.thread.type) throw new Error(missing);
  writable({ ...log, thread }, edit);
}

async function publish(rest: Transport, read: Read, edit: Edit, log: Log) {
  await checkDestination(rest, log, edit);
  const result = await send(rest, log, edit);
  const updated = noteLog(await read());
  const receipt = prior(updated, edit);
  if (receipt) return (await verified(updated, receipt, read, false)).note;
  if (updated.latest?.version !== log.latest?.version) throw conflict(updated);
  if ('error' in result) throw result.error;
  throw new Error('Discord did not confirm the public notes revision.');
}

export async function forumNotes(agent: ForumAgent, rest: Transport, post: string, options: Options) {
  const { history, version, file } = options;
  const read = () => agent.snapshot()(post);
  if (history) {
    if (version !== undefined || file !== undefined) throw new Error('Use --history alone.');
    const log = noteLog(await read());
    return { versions: log.revisions.toReversed().map(info), conflicts: log.conflicts.toReversed() };
  }
  if (file === undefined) return (await readNotes(read, version)).note;
  if (!version || !file) throw new Error('Supply the version you edited and a Markdown file.');
  if (version !== '0') discordId(version);
  const { readSharedFile } = await import('./artifacts.js');
  const { bytes } = await readSharedFile(resolve(file), [process.cwd()], maxNoteBytes, new Set(['.md']));
  const digest = sha256Hex(decodeNote(bytes));
  return save(rest, read, { data: bytes, digest, base: version, author: agent.me });
}
