import { defaultInbound } from './config.js';
import { attachmentBytes, type ForumMessage } from './forum-api.js';

type File = ForumMessage['attachments'][number];
type Image = { data: string; bytes: number };
type Decoded = { text: string } | { kind: string; png: Image };

export function checkFiles(messages: ForumMessage[]) {
  const files = messages.flatMap(m => m.attachments);
  if (files.length > 8 || files.reduce((total, file) => total + file.size, 0) > defaultInbound.maxTotalBytes)
    {throw new Error('Conversation exceeds eight files or 64 MiB.');}
}

function validate(file: File, images: boolean): 'text' | 'image' {
  if (!Number.isSafeInteger(file.size) || file.size < 0) throw new Error('Invalid attachment size.');
  if (/\.(txt|md)$/i.test(file.filename) && file.size <= 16384) return 'text';
  if (images && /\.(png|jpe?g|gif|webp|avif)$/i.test(file.filename) && file.size <= defaultInbound.maxFileBytes)
    {return 'image';}
  throw new Error('Use .txt or .md up to 16 KiB, or enable --images for supported images up to 32 MiB.');
}

async function image(bytes: Buffer, name: string) {
  const { detectMediaFormat, imagePreview, inboundLimits } = await import('./inbound-media.js');
  const format = detectMediaFormat(bytes);
  const extension = name.split('.').at(-1)?.toLowerCase().replace(/^jpeg$/, 'jpg');
  if (!format || format.video || format.extension !== extension) throw new Error('Unsupported or mislabeled image.');
  const preview = await imagePreview(bytes);
  if (preview.output.length > inboundLimits.fileBytes) throw new Error('Image preview exceeds 8 MiB.');
  const kind = preview.kind + (preview.resized ? ', resized to fit 2048 pixels' : '');
  return { kind, png: { data: preview.output.toString('base64'), bytes: preview.output.length } };
}

export function mediaFile(file: File, post: string, images: boolean) {
  const kind = validate(file, images);
  const read = () => attachmentBytes(file, post, kind === 'image' ? defaultInbound.maxFileBytes : 16384);
  const decode = async (bytes: Buffer): Promise<Decoded> => kind === 'image' ? image(bytes, file.filename)
    : { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes) };
  return { file, read, decode };
}

export function previews() {
  const pngs: string[] = [];
  let total = 0;
  const add = async (png: Image) => {
    const { inboundLimits } = await import('./inbound-media.js');
    total += png.bytes;
    if (total > inboundLimits.totalBytes) throw new Error('Image previews exceed 16 MiB.');
    return pngs.push(png.data);
  };
  return { pngs, add };
}
