import { Routes } from 'discord.js';
import { resolve } from 'node:path';
import { readSharedFile } from './artifacts.js';
import { sha256Hex, sha256Json } from './digest.js';
import { artifactExtensions } from './file-references.js';
import type { Discussion } from './forum-agent.js';
import { attachmentBytes, attachmentVersion, postReceipt, type Transport } from './forum-api.js';
import { fileLimit } from './forum-task.js';

const fileTypes = new Set([...artifactExtensions, '.diff', '.patch']);
export async function readUpload(file: string) {
  const { result, bytes } = await readSharedFile(resolve(file), [process.cwd()], fileLimit, fileTypes);
  const { name, hash } = result.artifact;
  return { name, hash, bytes };
}

type Upload = Awaited<ReturnType<typeof readUpload>> & {
  post: string; me: string; key: string;
  body: { content: string; allowed_mentions: { parse: string[]; replied_user: boolean } };
};

// Discord's nonce covers close races. The visible receipt also survives a long gap between processes.
export async function uploadFile(rest: Transport, read: () => Promise<Discussion>, upload: Upload) {
  const { me, post, key, name, bytes, hash } = upload;
  const nonce = sha256Json(['file', me, post, key]).slice(0, 24);
  const footer = '\n-# File receipt · `' + nonce + '`';
  const content = upload.body.content.trim() + footer;
  if (content.length > 2000) throw new Error('Shorten the caption to leave room for the file receipt.');
  const receipt = ({ messages }: Discussion) => {
    const matches = messages.filter(m => m.author.id === me && m.author.bot && !m.webhook_id && m.content.includes(footer));
    const [message] = matches;
    if (!message) return undefined;
    const [file] = message.attachments;
    if (matches.length !== 1 || message.content !== content || message.edited_timestamp || message.message_reference ||
        message.attachments.length !== 1 || !file || file.filename !== name || file.size !== bytes.length)
      {throw new Error('Conflicting file receipt. Check the original post.');}
    return { message, file, version: attachmentVersion(message) };
  };
  const start = await read();
  const existing = receipt(start);
  const send = async () => {
    if (start.thread.thread_metadata?.archived) throw new Error('Cannot upload to an archived post.');
    const body = { ...upload.body, content, nonce, enforce_nonce: true };
    const sent = await rest.post(Routes.channelMessages(post), { body, files: [{ name, data: bytes }] })
      .then(result => ({ id: postReceipt.parse(result).id }), (error: unknown) => ({ error }));
    const saved = receipt(await read());
    if (!saved && 'error' in sent) throw sent.error;
    if (!saved || ('id' in sent && saved.message.id !== sent.id)) throw new Error('Discord did not confirm the file receipt.');
    return saved;
  };
  const saved = existing ?? await send();
  const downloaded = await attachmentBytes(saved.file, post);
  if (sha256Hex(downloaded) !== hash) throw new Error('File receipt digest mismatch. Check the original upload.');
  const final = receipt(await read());
  if (final?.version !== saved.version) throw new Error('File receipt changed during verification.');
  return { message: final.message, sha256: hash };
}
