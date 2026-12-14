import { defaultInbound } from './config.js';
import { attachmentBytes, attachmentVersion, type ForumMessage } from './forum-api.js';
import { readReply, replyHash } from './forum-reply.js';

type File = ForumMessage['attachments'][number];
type Part = { label: string; png?: { data: string; bytes: number } };

function validate(file: File, images: boolean): 'text' | 'image' {
  if (!Number.isSafeInteger(file.size) || file.size < 0) throw Error('Invalid attachment size.');
  if (/\.(txt|md)$/i.test(file.filename) && file.size <= 16384) return 'text';
  if (images && /\.(png|jpe?g|gif|webp|avif)$/i.test(file.filename) && file.size <= defaultInbound.maxFileBytes)
    return 'image';
  throw Error('Use .txt or .md up to 16 KiB, or enable --images for supported images up to 32 MiB.');
}

function plan(history: ForumMessage[], images: boolean, me: string) {
  const files = history.flatMap(message => message.attachments);
  if (files.length > 8 || files.reduce((total, file) => total + file.size, 0) > defaultInbound.maxTotalBytes)
    throw Error('Conversation exceeds eight files or 64 MiB.');
  return history.map(message => {
    const hash = message.author.id === me ? replyHash(message) : undefined;
    const attachments = message.attachments.map(file => {
      if (!hash) {
        const kind = validate(file, images);
        return () => decode(file, message.channel_id, kind);
      }
      if (file.size > 65536) throw Error('Conversation exceeds 64 KiB. Start a new post.');
      return async (): Promise<Part> => ({ label: 'Assistant — ' + await readReply(message, hash, 65536) });
    });
    return { message, hash, attachments };
  });
}

async function decode(file: File, post: string, kind: 'text' | 'image'): Promise<Part> {
  const bytes = await attachmentBytes(file, post, kind === 'image' ? defaultInbound.maxFileBytes : 16384);
  if (kind === 'text') return { label: file.filename + ' — ' + new TextDecoder('utf-8', { fatal: true }).decode(bytes) };
  const { detectMediaFormat, imagePreview, inboundLimits } = await import('./inbound-media.js');
  const format = detectMediaFormat(bytes);
  const extension = file.filename.split('.').at(-1)?.toLowerCase().replace(/^jpeg$/, 'jpg');
  if (!format || format.video || format.extension !== extension) throw Error('Unsupported or mislabeled image.');
  const preview = await imagePreview(bytes);
  if (preview.output.length > inboundLimits.fileBytes) throw Error('Image preview exceeds 8 MiB.');
  const label = JSON.stringify(file.filename) + ' (' + preview.kind + (preview.resized ? ', resized to fit 2048 pixels)' : ')');
  return { label, png: { data: preview.output.toString('base64'), bytes: preview.output.length } };
}

function conversation() {
  const parts = ['Reply to the last user message in this conversation.'];
  const pngs: string[] = [];
  let length = Buffer.byteLength(parts[0] ?? ''), encoded = 0;
  const add = (text: string) => {
    length += 1 + Buffer.byteLength(text);
    if (length > 65536) throw Error('Conversation exceeds 64 KiB. Start a new post.');
    parts.push(text);
  };
  const attach = async ({ label, png }: Part) => {
    if (!png) return add(label);
    const { inboundLimits } = await import('./inbound-media.js');
    encoded += png.bytes;
    if (encoded > inboundLimits.totalBytes) throw Error('Image previews exceed 16 MiB.');
    pngs.push(png.data);
    add('Image ' + pngs.length + ' — ' + label);
  };
  return { parts, pngs, add, attach };
}

// Follow-ups often refer to the same screenshot. Keep only the last prompt's decoded files.
export function chatPrompt(images = false) {
  let previous = new Map<string, Part>();
  return async (history: ForumMessage[], me: string) => {
    const prompt = conversation();
    const files = new Map<string, Part>();
    let downloaded = false;
    for (const { message, hash, attachments } of plan(history, images, me)) {
      const name = message.author.id === me ? 'Assistant' : 'User ' + message.author.id;
      if (!hash) prompt.add(name + ' — ' + message.content);
      if (!attachments.length) continue;
      const version = attachmentVersion(message);
      for (const [index, load] of attachments.entries()) {
        const key = version + '/' + index;
        const saved = previous.get(key);
        if (!saved) downloaded = true;
        const part = saved ?? await load();
        files.set(key, part);
        await prompt.attach(part);
      }
    }
    previous = files;
    return { text: prompt.parts.join('\n'), pngs: prompt.pngs, downloaded };
  };
}
