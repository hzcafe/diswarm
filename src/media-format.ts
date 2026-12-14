import { extname } from 'node:path';
import type { Artifact } from './types.js';

type Header = (bytes: Buffer) => boolean;
type Format = { extension: string; mimeType: string; header: Header; original?: Header };
const startsWith = (...signature: number[]): Header => {
  const prefix = Buffer.from(signature);
  return bytes => bytes.subarray(0, prefix.length).equals(prefix);
};
const iso: Header = bytes => bytes.toString('ascii', 4, 8) === 'ftyp';
const formats: Format[] = [
  { extension: 'png', mimeType: 'image/png', header: startsWith(137, 80, 78, 71, 13, 10, 26, 10) },
  { extension: 'jpg', mimeType: 'image/jpeg', header: startsWith(255, 216, 255) },
  { extension: 'gif', mimeType: 'image/gif', header: b => /^GIF8[79]a/.test(b.toString('ascii', 0, 6)) },
  { extension: 'webp', mimeType: 'image/webp', header: b => b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP' },
  { extension: 'avif', mimeType: 'image/avif', header: b => iso(b) && /avif|avis/.test(b.toString('ascii', 8, 32)) },
  { extension: 'mov', mimeType: 'video/quicktime', header: iso, original: b => b.toString('ascii', 8, 32).includes('qt  ') },
  { extension: 'mp4', mimeType: 'video/mp4', header: iso },
  { extension: 'webm', mimeType: 'video/webm', header: startsWith(0x1a, 0x45, 0xdf, 0xa3), original: b => b.subarray(0, 4096).includes('webm') },
];
export const mediaMimeTypes: ReadonlyMap<string, string> = new Map(formats.map(f => [f.extension, f.mimeType]));
const view = (data: Uint8Array) => Buffer.from(data.buffer, data.byteOffset, data.byteLength);

export function detectMediaFormat(data: Uint8Array) {
  const bytes = view(data);
  const format = formats.find(f => f.header(bytes) && (f.original?.(bytes) ?? true));
  if (format) return { extension: format.extension, mimeType: format.mimeType, video: format.mimeType.startsWith('video/') };
}

export function nativeMimeType(data: Uint8Array) {
  return detectMediaFormat(data)?.mimeType ?? 'application/octet-stream';
}

export function artifactKind(path: string, data: Uint8Array): Artifact['kind'] {
  const extension = extname(path).slice(1).toLowerCase();
  const format = formats.find(f => f.extension === (extension === 'jpeg' ? 'jpg' : extension));
  if (!format?.header(view(data))) return 'file';
  return format.mimeType.startsWith('video/') ? 'video' : 'image';
}
