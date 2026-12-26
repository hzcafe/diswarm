import { detectMediaFormat } from './media-format.js';
export { detectMediaFormat } from './media-format.js';
import { readBoundedStream } from './bounded-stream.js';
import sharp from 'sharp';
import type { Attachment } from 'discord.js';
import { defaultInbound, type InboundConfig } from './config.js';
import { InboundMediaCache, type SavedMedia } from './inbound-cache.js';
import type { InputImage } from './types.js';

export type InputAttachment = Pick<Attachment, 'name' | 'url' | 'contentType' | 'size'>;
export type MessageAttachments = ReadonlyMap<string, InputAttachment>;
export interface IncomingMedia {
  previews: Array<{ image: InputImage; caption: string }>;
  notes: string[];
  warnings: string[];
  originals?: SavedMedia[];
}
export type MediaFetch = (url: string, options: RequestInit) => Promise<Response>;
const MiB = 1024 * 1024;
// These are preview resource limits, separate from configurable original-file limits.
export const inboundLimits = { fileBytes: 8 * MiB, totalBytes: 16 * MiB, pixels: 40_000_000 };
const downloadTimeoutMs = 15_000;

export class MediaRetryError extends Error {
  constructor() { super('Media download temporarily unavailable'); }
}
class MediaRejected extends Error {}

// Downloads use exact trusted media hosts, no credentials, custom ports or redirects.
export function discordMediaURL(value: string): string | undefined {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return undefined;
    if (!['cdn.discordapp.com', 'media.discordapp.net'].includes(url.hostname)) return undefined;
    return url.href;
  } catch { return undefined; }
}
const label = (value: string) => JSON.stringify(value.replace(/[\r\n\x00-\x1f]/g, ' ').slice(0, 160));
const sourceURL = (value: string) => {
  try {
    const url = new URL(value);
    return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password && value.length <= 4096 ? url.href : '';
  } catch { return ''; }
};
async function download(url: string, maxBytes: number, fetcher: MediaFetch, spent: (bytes: number) => void): Promise<Buffer> {
  let response: Response;
  try { response = await fetcher(url, { redirect: 'manual', signal: AbortSignal.timeout(downloadTimeoutMs) }); }
  catch { throw new MediaRetryError(); }
  const reject = async (error: Error): Promise<never> => { await response.body?.cancel().catch(() => {}); throw error; };
  if ([408, 429].includes(response.status) || response.status >= 500) return reject(new MediaRetryError());
  if (!response.ok) return reject(new MediaRejected(`download unavailable (HTTP ${response.status})`));
  const limit = `exceeds the remaining byte limit (${maxBytes} bytes)`;
  if (Number(response.headers.get('content-length')) > maxBytes) return reject(new MediaRejected(limit));
  if (!response.body) throw new MediaRejected('download was empty');
  try {
    return await readBoundedStream(response.body, maxBytes, () => new MediaRejected(limit), spent);
  } catch (error) {
    if (error instanceof MediaRejected) throw error;
    throw new MediaRetryError();
  }
}

export async function downloadBoardAttachment(file: InputAttachment, maxBytes: number): Promise<Buffer> {
  const url = discordMediaURL(file.url);
  if (!url || file.size > maxBytes || maxBytes < 0) throw new MediaRejected('Attachment outside the download policy');
  return download(url, maxBytes, fetch, () => {});
}

export async function imagePreview(original: Buffer) {
  const decoder = sharp(original, { limitInputPixels: inboundLimits.pixels, pages: 1, failOn: 'error' });
  const metadata = await decoder.metadata();
  const animated = (metadata.pages ?? 1) > 1 || metadata.format === 'gif';
  const resized = Math.max(metadata.width, metadata.height) > 2048;
  const output = await decoder.rotate().resize({ width: 2048, height: 2048, fit: 'inside', withoutEnlargement: true }).png().toBuffer();
  const kind = animated ? 'first frame only; animation has not been viewed' : 'image';
  return { metadata, kind, resized, output };
}

type MediaFormat = NonNullable<ReturnType<typeof detectMediaFormat>>;
type MediaContext = { cache: InboundMediaCache; inputId: string; cacheOnly?: boolean };
interface MediaRun {
  limits: InboundConfig;
  fetcher: MediaFetch;
  context?: MediaContext;
  result: Required<IncomingMedia>;
  downloaded: number;
  encoded: number;
  attempted: number;
  retry: boolean;
}
interface MediaItem { file: InputAttachment; key: string; name: string; source: string; warn: (reason: string) => void }
interface Original { bytes: Buffer; format: MediaFormat; saved?: SavedMedia }

const supportedType = (file: InputAttachment) =>
  /^(image\/(png|jpe?g|webp|gif|avif)|video\/(mp4|quicktime|webm))$/i.test(file.contentType?.split(';')[0] ?? '') ||
  /\.(png|jpe?g|webp|gif|avif|mp4|mov|webm)$/i.test(file.name);

function mediaItem(run: MediaRun, attachmentId: string, file: InputAttachment): MediaItem {
  const name = label(file.name);
  const link = sourceURL(file.url);
  const source = link ? ` Source: ${link}` : '';
  const warn = (reason: string) => { const text = `${name}: ${reason}.`; run.result.warnings.push(text); run.result.notes.push(`${text}${source}`); };
  return { file, key: `attachment:${attachmentId}`, name, source, warn };
}

async function retainedOriginal(run: MediaRun, item: MediaItem, url: string) {
  const { context } = run;
  try {
    // Older installations indexed staged uploads by CDN path. Only look up
    // that legacy key for a file in the current attachment collection.
    return await context?.cache.lookup(context.inputId, item.key, `discord:${new URL(url).pathname}`);
  } catch {
    item.warn('the previous local copy could not be read; trying the supplied media URL');
    return undefined;
  }
}

async function obtainOriginal(run: MediaRun, item: MediaItem, url: string): Promise<{ bytes: Buffer; saved?: SavedMedia }> {
  const retained = await retainedOriginal(run, item, url);
  const budget = Math.min(run.limits.maxFileBytes, run.limits.maxTotalBytes - run.downloaded);
  if (retained) {
    if (retained.bytes.length > budget) throw new MediaRejected(`saved original exceeds the remaining byte limit (${Math.max(0, budget)} bytes)`);
    run.downloaded += retained.bytes.length;
    return { bytes: retained.bytes, saved: retained.saved };
  }
  if (run.context?.cacheOnly) throw new MediaRejected('attachment unavailable after the download retry window');
  if (budget <= 0 || item.file.size > budget) throw new MediaRejected(`exceeds the remaining byte limit (${Math.max(0, budget)} bytes)`);
  return { bytes: await download(url, budget, run.fetcher, count => { run.downloaded += count; }) };
}

async function keepOriginal(run: MediaRun, item: MediaItem, original: Original): Promise<SavedMedia | undefined> {
  const { context } = run;
  if (!context) return original.saved;
  try {
    const saved = original.saved ?? await context.cache.save(context.inputId, item.key, original.bytes, original.format);
    run.result.originals.push(saved);
    run.result.notes.push(`Original ${item.name}: ${JSON.stringify(saved.path)} (${saved.mimeType}, ${saved.bytes} bytes; retained at least until ${new Date(saved.retainedUntil).toISOString()}).${item.source}`);
    return saved;
  } catch (error) {
    item.warn(error instanceof Error ? `original could not be saved: ${error.message}` : 'original could not be saved');
    return original.saved;
  }
}

async function fetchOriginal(run: MediaRun, item: MediaItem): Promise<Original | undefined> {
  try {
    const url = discordMediaURL(item.file.url);
    if (!url) throw new MediaRejected('no supported Discord attachment URL was supplied');
    const { bytes, saved } = await obtainOriginal(run, item, url);
    const format = detectMediaFormat(bytes);
    if (!format) throw new MediaRejected('download was not the expected supported image or video');
    return { bytes, format, saved: await keepOriginal(run, item, { bytes, format, saved }) };
  } catch (error) {
    if (error instanceof MediaRetryError) { run.retry = true; return undefined; }
    if (!(error instanceof MediaRejected)) throw error;
    item.warn(error.message);
    return undefined;
  }
}

function frameNote(name: string, metadata: Awaited<ReturnType<typeof imagePreview>>['metadata']) {
  const cycle = metadata.delay ? `, ${metadata.delay.reduce((sum, ms) => sum + ms, 0)} ms per animation cycle` : '';
  return `${name}: ${metadata.width}×${metadata.height}, ${metadata.pages ?? 1} frame(s)${cycle}.`;
}

async function addPreview(run: MediaRun, item: MediaItem, original: Original): Promise<void> {
  const { previews, notes } = run.result;
  try {
    const { metadata, kind, resized, output } = await imagePreview(original.bytes);
    if (output.length > inboundLimits.fileBytes || run.encoded + output.length > inboundLimits.totalBytes) throw new Error('decoded preview exceeds the image byte limit');
    run.encoded += output.length;
    previews.push({
      image: { type: 'image', url: `data:image/png;base64,${output.toString('base64')}` },
      caption: `Image ${previews.length + 1}: ${item.name} (${kind}${resized ? '; resized to fit 2048 pixels' : ''}).${item.source}`,
    });
    if (original.saved) notes.push(frameNote(item.name, metadata));
  } catch (error) { item.warn(`preview unavailable${original.saved ? '; original is available locally' : ''}: ${error instanceof Error ? error.message : 'decoding failed'}`); }
}

async function prepareAttachment(run: MediaRun, attachmentId: string, file: InputAttachment): Promise<void> {
  const item = mediaItem(run, attachmentId, file);
  if (!supportedType(file)) { item.warn('sent as a link only; this attachment format is not supported'); return; }
  if (++run.attempted > run.limits.maxFiles) { item.warn(`only ${run.limits.maxFiles} media files per message are supported`); return; }
  const original = await fetchOriginal(run, item);
  if (!original) return;
  if (original.format.video) {
    run.result.notes.push(`${item.name}: video has not been viewed.${original.saved ? ' Use the original file for frame extraction.' : ''}`);
    return;
  }
  await addPreview(run, item, original);
}

/** Save original media before deriving optional native-image previews. */
export async function prepareIncomingMedia(attachments: MessageAttachments, fetcher: MediaFetch = fetch,
  context?: MediaContext): Promise<IncomingMedia> {
  const limits = context?.cache.limits ?? { ...defaultInbound, maxFileBytes: inboundLimits.fileBytes, maxTotalBytes: inboundLimits.totalBytes };
  const run: MediaRun = { limits, fetcher, context, result: { previews: [], notes: [], warnings: [], originals: [] },
    downloaded: 0, encoded: 0, attempted: 0, retry: false };
  for (const [attachmentId, file] of attachments) await prepareAttachment(run, attachmentId, file);
  if (run.retry) throw new MediaRetryError();
  const { previews, notes, warnings, originals } = run.result;
  return { previews, notes, warnings, ...(originals.length ? { originals } : {}) };
}
