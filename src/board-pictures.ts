import { z } from 'zod';
import { sha256Hex } from './digest.js';
import { createHash } from 'node:crypto';
import { crc32, deflateSync } from 'node:zlib';
import sharp from 'sharp';
import { detectMediaFormat, inboundLimits } from './inbound-media.js';
import type { Store } from './store.js';
import type { ParticipantProfile } from './board-profiles.js';

export const maxPictureBytes = 256 * 1024;
const unsupported = 'Choose a PNG, JPEG, GIF or WebP picture up to 256 KiB.';
const unavailable = () => new Error('This picture is unavailable.');
export type PictureChange = { kind: 'upload'; bytes: Buffer } | { kind: 'pattern'; seed: number } | { kind: 'remove' };
const pictureFormat = z.enum(['png', 'jpeg', 'gif', 'webp']);
type Format = z.infer<typeof pictureFormat>;
type StoredPicture = { revision: number; seed: number; format: Format | null; sha256: string | null };

function chunk(type: string, data: Buffer) {
  const size = Buffer.alloc(4);
  const body = Buffer.concat([Buffer.from(type), data]);
  const checksum = Buffer.alloc(4);
  size.writeUInt32BE(data.length);
  checksum.writeUInt32BE(crc32(body));
  return Buffer.concat([size, body, checksum]);
}

function patternCell(bits: Buffer, row: number, col: number) {
  return row >= 0 && row < 5 && col >= 0 && col < 5 && (bits[row] ?? 0) & (1 << Math.min(col, 4 - col));
}

// A small, symmetric raster generated from the actor's seed. The PNG has one RGB scanline filter per row.
function pattern(seed: number) {
  const bits = createHash('sha256').update(String(seed)).digest();
  const side = 56;
  const stride = 1 + side * 3;
  const pixels = Buffer.alloc(side * stride);
  for (let y = 0; y < side; y++) {
    const row = (y >> 3) - 1;
    for (let x = 0; x < side; x++) {
      const filled = patternCell(bits, row, (x >> 3) - 1);
      for (let c = 0; c < 3; c++)
        {pixels[y * stride + 1 + x * 3 + c] = filled ? 40 + ((bits[5 + c] ?? 0) % 135) : 244;}
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(side);
  header.writeUInt32BE(side, 4);
  header[8] = 8;
  header[9] = 2;
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(pixels)),
    chunk('IEND', Buffer.alloc(0))
  ]);
}

async function uploadedFormat(bytes: Buffer): Promise<Format> {
  if (!bytes.length || bytes.length > maxPictureBytes) throw new Error(unsupported);
  const limit = inboundLimits.pixels;
  try {
    const mime = detectMediaFormat(bytes)?.mimeType;
    if (!mime || !['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(mime))
      {throw new Error(unsupported);}
    const img = sharp(bytes, { animated: true, limitInputPixels: limit, failOn: 'warning' });
    const { width, height, format } = await img.metadata();
    const decoded = pictureFormat.parse(format);
    if (!width || !height || width * height > limit) throw new Error(unsupported);
    // Decode every frame before retaining an original that Discord will display.
    await img.stats();
    return decoded;
  } catch {
    throw new Error(unsupported);
  }
}

export class BoardPictures {
  constructor(
    private readonly store: Store,
    private readonly forum: string
  ) {
    store.db.exec(`CREATE TABLE IF NOT EXISTS board_profile_pictures (
      forum TEXT NOT NULL, actor TEXT NOT NULL, revision INTEGER NOT NULL, seed INTEGER NOT NULL,
      format TEXT, sha256 TEXT, bytes BLOB, PRIMARY KEY(forum,actor));
      CREATE TABLE IF NOT EXISTS board_picture_changes (
      forum TEXT NOT NULL, target TEXT NOT NULL, request TEXT NOT NULL, editor TEXT NOT NULL, change TEXT NOT NULL,
      expected INTEGER, revision INTEGER NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(forum,target,request));`);
  }
  private row(actor: string) {
    return this.store.db
      .query<
        StoredPicture,
        [string, string]
      >('SELECT revision,seed,format,sha256 FROM board_profile_pictures WHERE forum=? AND actor=?')
      .get(this.forum, actor);
  }
  private defaultSeed(actor: string) {
    return createHash('sha256')
      .update(this.forum + '/' + actor)
      .digest()
      .readUInt32BE();
  }
  metadata(actor: string) {
    const r = this.row(actor);
    if (!r) return { revision: 0, seed: this.defaultSeed(actor), format: 'png' as const, source: 'pattern' as const, sha256: null };
    return {
      revision: r.revision,
      seed: r.seed,
      format: r.format ?? 'png',
      source: r.sha256 ? ('upload' as const) : ('pattern' as const),
      sha256: r.sha256 ?? null
    };
  }
  // Callers resolve the profile or message author within the current task or named Board audience.
  file(profile: Pick<ParticipantProfile, 'actor' | 'picture'>) {
    const { actor, picture } = profile;
    if (this.metadata(actor).revision !== picture.revision)
      {throw new Error('The picture changed. Refresh the profile.');}
    const bytes =
      picture.source === 'upload'
        ? this.store.db
            .query<
              { bytes: Uint8Array },
              [string, string]
            >('SELECT bytes FROM board_profile_pictures WHERE forum=? AND actor=?')
            .get(this.forum, actor)?.bytes
        : pattern(picture.seed);
    if (!bytes) throw unavailable();
    return {
      name: 'picture.' + picture.format,
      bytes: Buffer.from(bytes),
      sha256: picture.sha256 ?? sha256Hex(Buffer.from(bytes)),
      type: 'image/' + picture.format
    };
  }
  response(profile: ParticipantProfile) {
    const f = this.file(profile);
    return new Response(new Uint8Array(f.bytes), {
      headers: {
        'content-type': f.type,
        'content-length': String(f.bytes.length),
        'x-diswarm-sha256': f.sha256,
        'x-content-type-options': 'nosniff',
        'cache-control': 'no-store'
      }
    });
  }
  async prepare(change: PictureChange) {
    if (change.kind === 'upload') {
      const format = await uploadedFormat(change.bytes);
      const digest = sha256Hex(change.bytes);
      return { digest, format, bytes: change.bytes, sha256: digest, seed: null };
    }
    if (change.kind === 'pattern') {
      if (!Number.isInteger(change.seed) || change.seed < 0 || change.seed > 0xffffffff)
        {throw new Error('Use a pattern number from 0 to 4294967295.');}
      return { digest: 'pattern:' + change.seed, format: null, bytes: null, sha256: null, seed: change.seed };
    }
    return { digest: 'remove', format: null, bytes: null, sha256: null, seed: null };
  }
  save(actor: string, revision: number, picture: Awaited<ReturnType<BoardPictures['prepare']>>) {
    this.store.db.query(
      `INSERT INTO board_profile_pictures VALUES(?,?,?,?,?,?,?) ON CONFLICT(forum,actor) DO UPDATE SET
       revision=excluded.revision,seed=coalesce(?,seed),format=excluded.format,sha256=excluded.sha256,bytes=excluded.bytes`
    ).run(this.forum, actor, revision, picture.seed ?? this.defaultSeed(actor), picture.format, picture.sha256, picture.bytes, picture.seed);
  }
}
