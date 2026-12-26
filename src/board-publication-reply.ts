import { journalPost, nativeCheckpoint, openBoardLog } from './board-journal.js';
import { isLocalPost } from './board-managed-history.js';
import { matchesFields } from './validation.js';
import { extname } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { MessageView } from '@vercel/board';
import { artifactKind, safeName } from './artifacts.js';
import { nativeEdits } from './board-publication-edit.js';
import { boardPrincipal, openBoardAuthority, type BoardAuthority } from './board-authority.js';
import { card } from './render.js';
import { verifiedNativeUpload } from './board-recovered-files.js';
import type { StageReport } from './board-task-stage.js';
import type { ArtifactConfig } from './config.js';
import { artifactExtensions } from './file-references.js';
import type { Artifact, UploadFile } from './types.js';

export const unavailable = () => new Error('The original task post or native reply is unavailable for publication.');

export function publishedArtifact(file: { name: string; bytes: Uint8Array; digest: string }): Artifact {
  const name = safeName(file.name);
  return { name, hash: file.digest, size: file.bytes.length, kind: artifactKind(name, file.bytes) };
}

export type ReplyRead = {
  report: StageReport; root: string; native: string; actor: string; limits: ArtifactConfig; revision?: number;
};
type JournalBody = {
  text: string; thread: string; re?: unknown; by?: { actor?: unknown }; attachments?: unknown; replyTo?: unknown;
};

function readJournal(dir: string, { native, actor, revision }: ReplyRead) {
  using db = openBoardLog(dir, false);
  const event = journalPost(db, Number(native));
  if (!event) throw unavailable();
  const body: JournalBody = JSON.parse(event.payload);
  const changes = revision === undefined ? [] : nativeEdits(db, native, body.thread, actor);
  return { event, body, changes };
}

async function nativeMessage(authority: BoardAuthority, event: string, { report, root, native, actor, revision }: ReplyRead) {
  const receipt = await authority.request(actor, '/posts/' + encodeURIComponent(event));
  if (!receipt.ok) throw unavailable();
  const { message: m }: { message?: MessageView } = await receipt.json();
  if (!m || !matchesFields(m, { id: native, channel: 'tasks/' + report.forum, re: root, revision: revision ?? Number(native) }))
    {throw unavailable();}
  const thread = await authority.request(actor, '/messages/' + root + '?limit=1');
  if (!thread.ok) throw unavailable();
  const { message: parent }: { message: MessageView } = await thread.json();
  if (parent.id !== root || parent.deleted || !parent.task) throw unavailable();
  return m;
}

function matchesRevision(m: MessageView, body: JournalBody, changes: ReturnType<typeof nativeEdits>, revision?: number) {
  if (revision === undefined) return !m.editedAt && body.text === m.text;
  const last = changes.at(-1);
  return last?.revision === revision && m.text === last.text;
}

function plainLocalPost(m: MessageView, author: string) {
  return !m.deleted && isLocalPost(m) && !m.blind && !m.links.length && !m.blocks.length &&
    matchesFields(m.by, { actor: author, principal: author }) && !m.by.profile;
}

function matchesJournal(m: MessageView, body: JournalBody, root: string, author: string) {
  return body.re === Number(root) && body.by?.actor === author &&
    isDeepStrictEqual(body.attachments ?? [], m.attachments) &&
    isDeepStrictEqual(body.replyTo, m.replyTo === null ? null : Number(m.replyTo));
}

function fitsFile(file: Awaited<ReturnType<typeof verifiedNativeUpload>>, a: MessageView['attachments'][number], limits: ArtifactConfig) {
  return matchesFields(file, { name: a.name, type: a.type }) && file.bytes.length === a.size && file.bytes.length <= limits.maxFileBytes;
}

async function nativeFiles(dir: string, authority: BoardAuthority, m: MessageView, { actor, limits }: ReplyRead) {
  const files: UploadFile[] = [];
  let total = 0;
  if (m.attachments.length && (!limits.enabled || m.attachments.length > limits.maxFiles))
    {throw new Error('Native evidence exceeds the configured attachment limits.');}
  for (const a of m.attachments) {
    const file = await verifiedNativeUpload(dir, authority, a.id, () => actor);
    const artifact = publishedArtifact(file);
    if (
      !fitsFile(file, a, limits) ||
      (total += a.size) > limits.maxTotalBytes ||
      !artifactExtensions.has(extname(artifact.name).toLowerCase()) ||
      files.some((f) => f.name === artifact.name)
    )
      {throw new Error('Native evidence has an unsupported name, size or type.');}
    files.push({ ...artifact, data: file.bytes });
  }
  return { files, total };
}

function checkFullText(text: string, files: UploadFile[], total: number, limits: ArtifactConfig) {
  const fullText = card(text, { title: 'Task reply' }, 'reply.txt').file;
  if (
    fullText &&
    (files.some((f) => f.name === fullText.name) ||
      Buffer.byteLength(text) > limits.maxFileBytes ||
      total + Buffer.byteLength(text) > limits.maxTotalBytes)
  )
    {throw new Error('The complete native reply exceeds the configured attachment limits.');}
}

export async function readReply(dir: string, read: ReplyRead) {
  const { report, root, native, actor, limits, revision } = read;
  const boundary = report.nativeHistory;
  if (Number(native) <= boundary.cursor || !isDeepStrictEqual(nativeCheckpoint(dir, boundary.cursor), boundary))
    {throw unavailable();}
  const { event, body, changes } = readJournal(dir, read);
  await using authority = await openBoardAuthority(dir);
  const m = await nativeMessage(authority, event.event_id, read);
  const author = boardPrincipal(actor);
  if (!matchesRevision(m, body, changes, revision) || !plainLocalPost(m, author) || !matchesJournal(m, body, root, author))
    {throw unavailable();}
  const { files, total } = await nativeFiles(dir, authority, m, read);
  checkFullText(m.text, files, total, limits);
  return {
    text: body.text,
    changes,
    replyTo: m.replyTo,
    files,
    event: event.event_id,
    attachments: m.attachments
  };
}
