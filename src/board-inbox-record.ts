import { sha256Hex } from './digest.js';
import { MessageType, type Message } from 'discord.js';
import type { Task } from './board.js';
import { defaultArtifacts, defaultInbound, type Config } from './config.js';
import { downloadBoardAttachment, MediaRetryError } from './inbound-media.js';
import { safeName } from './artifacts.js';
import { nativeFileLimit, nativeFileName } from './board-recovered-files.js';
import type { UploadFile } from './types.js';
import { BoardEvidenceFull, type BoardService } from './board-service.js';

export type DownloadSlot = <T>(work: () => Promise<T>) => Promise<T>;

function fromAllowedHuman(msg: Message, config: Config) {
  return !msg.author.bot && !msg.webhookId && config.allowedUserIds.includes(msg.author.id) &&
    (msg.type === MessageType.Default || msg.type === MessageType.Reply);
}

export function isRecordable(msg: Message, task: Task, { config, forum }: { config: Config; forum: string }) {
  if (msg.channelId !== task.channel || msg.guildId !== config.guildId) return false;
  if (!msg.channel.isThread() || msg.channel.parentId !== forum || !fromAllowedHuman(msg, config)) return false;
  return !!task.recordAfter && BigInt(msg.id) > BigInt(task.recordAfter);
}

export function replySource(msg: Message, editedAt: number | undefined) {
  const reference = msg.reference;
  return {
    channel: msg.channelId,
    message: msg.id,
    replyTo: !reference?.channelId || reference.channelId === msg.channelId ? reference?.messageId : undefined,
    editedAt
  };
}

interface AttachmentRun {
  writer: string;
  config: Config;
  downloadSlot: DownloadSlot;
}

function fileLimit({ writer, config }: AttachmentRun, remaining: number) {
  const limits = config.artifacts ?? defaultArtifacts;
  const inbound = config.inbound ?? defaultInbound;
  return Math.min(remaining, inbound.maxFileBytes, limits.maxFileBytes, writer === 'source' ? Infinity : nativeFileLimit);
}

function admitsAttachment({ writer, config }: AttachmentRun, name: string, attempt: number) {
  const limits = config.artifacts ?? defaultArtifacts;
  const inbound = config.inbound ?? defaultInbound;
  return limits.enabled && attempt <= Math.min(inbound.maxFiles, limits.maxFiles) && (writer === 'source' || nativeFileName(name));
}

type Attachment = Message['attachments'] extends Map<string, infer A> ? A : never;

async function download(run: AttachmentRun, file: Attachment, remaining: number): Promise<Buffer | string> {
  const name = safeName(file.name);
  try {
    const bytes = await run.downloadSlot(() => downloadBoardAttachment(file, fileLimit(run, remaining)));
    if (run.writer !== 'source' && !bytes.length) return name + ': empty attachment.';
    return bytes;
  } catch (error) {
    if (error instanceof MediaRetryError) throw error;
    return `${name}: ${error instanceof Error ? error.message : 'attachment unavailable'}.`;
  }
}

export async function inboundAttachments(msg: Message, run: AttachmentRun) {
  const limits = run.config.artifacts ?? defaultArtifacts;
  const inbound = run.config.inbound ?? defaultInbound;
  const files: UploadFile[] = [];
  const notices: string[] = [];
  let remaining = Math.min(limits.maxTotalBytes, inbound.maxTotalBytes);
  let attempts = 0;
  for (const [discordId, file] of msg.attachments) {
    const name = safeName(file.name);
    attempts += 1;
    if (!admitsAttachment(run, name, attempts)) {
      notices.push(`${name}: attachment outside the configured sharing limits.`);
      continue;
    }
    const bytes = await download(run, file, remaining);
    if (typeof bytes === 'string') {
      notices.push(bytes);
      continue;
    }
    remaining -= bytes.length;
    files.push({
      ...(/^\d{1,20}$/.test(discordId) ? { discordId } : {}),
      name,
      hash: sha256Hex(bytes),
      size: bytes.length,
      kind: 'file',
      data: bytes
    });
  }
  return { files, notices };
}

export function replyEntry(
  msg: Message,
  source: ReturnType<typeof replySource>,
  { files, notices }: { files: UploadFile[]; notices: string[] }
) {
  const attachmentIds = [...msg.attachments.keys()];
  return {
    source:
      attachmentIds.length && attachmentIds.every((id) => /^\d{1,20}$/.test(id))
        ? { ...source, attachmentIds }
        : source,
    text: msg.content,
    notices,
    files: files.map(({ data: _data, ...info }) => info)
  };
}

// A full evidence store still records the reply, with a notice in place of each file.
export async function recordReply(
  board: BoardService,
  { actor, request, input, task }: { actor: string; request: string; input: unknown; task: Task },
  entry: ReturnType<typeof replyEntry>,
  files: UploadFile[]
) {
  try {
    return await board.recordDiscordReply({ actor, request, input, task, entry, files });
  } catch (error) {
    if (!(error instanceof BoardEvidenceFull)) throw error;
    const unavailable = files.map((file) => file.name + ': evidence storage is full.');
    return await board.recordDiscordReply({ actor, request, input, task,
      entry: { ...entry, files: [], notices: [...entry.notices, ...unavailable] }, files: [] });
  }
}
