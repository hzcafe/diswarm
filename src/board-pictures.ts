import { createHash } from 'node:crypto';
import { crc32, deflateSync } from 'node:zlib';
import sharp from 'sharp';
import { detectMediaFormat, inboundLimits } from './inbound-media.js';
import type { Store } from './store.js';
import type { BoardService } from './board-service.js';
import type { ParticipantProfile } from './board-profiles.js';

export const maxPictureBytes = 256 * 1024;
const unsupported = 'Choose a PNG, JPEG, GIF or WebP picture up to 256 KiB.';
const unavailable = () => Error('This picture is unavailable.');
type Change = { bytes: Buffer } | { seed: number } | { remove: true };
type Editor = { credential: string } | { member: string; profile: () => Promise<ParticipantProfile> };
type Format = 'png' | 'jpeg' | 'gif' | 'webp';
type StoredPicture = { revision: number; seed: number; format: Format | null; sha256: string | null };
const hash = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');

// A small, symmetric raster generated from the actor's seed. The PNG has one RGB scanline filter per row.
function pattern(seed: number) {
  const bits = createHash('sha256').update(String(seed)).digest();
  const side = 56,
    stride = 1 + side * 3;
  const pixels = Buffer.alloc(side * stride);
  for (let y = 0; y < side; y++) {
    const row = (y >> 3) - 1;
    for (let x = 0; x < side; x++) {
      const col = (x >> 3) - 1;
      const filled = row >= 0 && row < 5 && col >= 0 && col < 5 && bits[row]! & (1 << Math.min(col, 4 - col));
      for (let c = 0; c < 3; c++)
        pixels[y * stride + 1 + x * 3 + c] = filled ? 40 + (bits[5 + c]! % 135) : 244;
    }
  }
  function chunk(type: string, data: Buffer) {
    const size = Buffer.alloc(4),
      body = Buffer.concat([Buffer.from(type), data]),
      checksum = Buffer.alloc(4);
    size.writeUInt32BE(data.length);
    checksum.writeUInt32BE(crc32(body));
    return Buffer.concat([size, body, checksum]);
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
  if (!bytes.length || bytes.length > maxPictureBytes) throw Error(unsupported);
  const limit = inboundLimits.pixels;
  try {
    const mime = detectMediaFormat(bytes)?.mimeType;
    if (!mime || !['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(mime))
      throw Error(unsupported);
    const img = sharp(bytes, { animated: true, limitInputPixels: limit, failOn: 'warning' });
    const info = await img.metadata();
    if (
      !['png', 'jpeg', 'gif', 'webp'].includes(info.format ?? '') ||
      !info.width ||
      !info.height ||
      info.width * info.height > limit
    )
      throw Error(unsupported);
    // Decode every frame before retaining an original that Discord will display.
    await img.stats();
    return info.format as Format;
  } catch {
    throw Error(unsupported);
  }
}

export class BoardPictures {
  constructor(
    private store: Store,
    private board: BoardService,
    private operators: readonly string[]
  ) {
    store.db.exec(`CREATE TABLE IF NOT EXISTS board_profile_pictures (
      forum TEXT NOT NULL, actor TEXT NOT NULL, revision INTEGER NOT NULL, seed INTEGER NOT NULL,
      format TEXT, sha256 TEXT, bytes BLOB, PRIMARY KEY(forum,actor));
      CREATE TABLE IF NOT EXISTS board_picture_changes (
      forum TEXT NOT NULL, target TEXT NOT NULL, request TEXT NOT NULL, editor TEXT NOT NULL, change TEXT NOT NULL,
      expected INTEGER, revision INTEGER NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(forum,target,request));`);
  }
  private get forum() {
    return this.board.tasks.forum;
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
    return {
      revision: r?.revision ?? 0,
      seed: r?.seed ?? this.defaultSeed(actor),
      format: r?.format ?? 'png',
      source: r?.sha256 ? ('upload' as const) : ('pattern' as const),
      sha256: r?.sha256 ?? null
    };
  }
  canEdit(member: string, target: string) {
    return (
      !this.board.memberAccess.status(member).suspended &&
      (target === 'discord:' + member ||
        this.operators.includes(member) ||
        (target.startsWith('agent:') && this.board.decisions.ownsAgent(member, target.slice(6))))
    );
  }
  // Callers resolve the profile or message author within the current task or named Board audience.
  file(profile: Pick<ParticipantProfile, 'actor' | 'picture'>) {
    const { actor, picture } = profile;
    if (this.metadata(actor).revision !== picture.revision)
      throw Error('The picture changed. Refresh the profile.');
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
      sha256: picture.sha256 ?? hash(Buffer.from(bytes)),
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
  async change(who: Editor, target: string, change: Change, request: string, expected?: number) {
    if (!request || request.length > 160) throw unavailable();
    const identify = () => {
      if ('credential' in who) {
        const id = this.board.decisions.agentEnrollment(who.credential);
        if ('agent:' + id.agent !== target) throw unavailable();
        return { actor: target, member: id.owner, version: id.accessVersion };
      }
      if (!this.canEdit(who.member, target)) throw unavailable();
      return {
        actor: 'discord:' + who.member,
        member: who.member,
        version: this.board.memberAccess.status(who.member).version
      };
    };
    const before = identify();
    const check = async () => {
      if (!(await this.board.postAccess(before.member, this.forum, 'write'))) throw unavailable();
      if ('profile' in who && (await who.profile()).actor !== target) throw unavailable();
      if (identify().version !== before.version) throw unavailable();
    };
    await check();
    const format = 'bytes' in change ? await uploadedFormat(change.bytes) : null;
    if ('seed' in change && (!Number.isInteger(change.seed) || change.seed < 0 || change.seed > 0xffffffff))
      throw Error('Use a pattern number from 0 to 4294967295.');
    const sha = 'bytes' in change ? hash(change.bytes) : null;
    const operation = sha ?? ('seed' in change ? 'pattern:' + change.seed : 'remove');
    await check();
    const db = this.store.db;
    return db
      .transaction(() => {
        if (identify().version !== before.version) throw unavailable();
        const receipt = db
          .query<
            { editor: string; change: string; expected: number | null; revision: number },
            string[]
          >('SELECT editor,change,expected,revision FROM board_picture_changes WHERE forum=? AND target=? AND request=?')
          .get(this.forum, target, request);
        if (receipt) {
          if (
            receipt.editor !== before.actor ||
            receipt.change !== operation ||
            receipt.expected !== (expected ?? null)
          )
            throw Error('This request already changed a different picture.');
          return { actor: target, appliedRevision: receipt.revision };
        }
        const old = this.metadata(target);
        if (expected !== undefined && expected !== old.revision)
          throw Error('The picture changed. Open the profile again.');
        const revision = old.revision + 1;
        db.query(
          'INSERT INTO board_profile_pictures VALUES(?,?,?,?,?,?,?) ON CONFLICT(forum,actor) DO UPDATE SET revision=excluded.revision,seed=excluded.seed,format=excluded.format,sha256=excluded.sha256,bytes=excluded.bytes'
        ).run(
          this.forum,
          target,
          revision,
          'seed' in change ? change.seed : old.seed,
          format,
          sha,
          'bytes' in change ? change.bytes : null
        );
        db.query('INSERT INTO board_picture_changes VALUES(?,?,?,?,?,?,?,?)').run(
          this.forum,
          target,
          request,
          before.actor,
          operation,
          expected ?? null,
          revision,
          Date.now()
        );
        return { actor: target, appliedRevision: revision };
      })
      .immediate();
  }
}
