import { createHmac } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { sha256Hex } from './digest.js';
import { boardPrincipal, type BoardAuthority } from './board-authority.js';
import type { BoardEntry, TaskScope } from './board.js';
import { nativeFileName, verifiedNativeUpload, matchesNativeUpload, uploadIds } from './board-recovered-files.js';
import { detectMediaFormat } from './inbound-media.js';
import { retainBoardFile } from './artifacts.js';
import type { ArtifactConfig } from './config.js';
import type { Store } from './store.js';
import { artifactMetadata, type Artifact, type UploadFile } from './types.js';
import { z } from 'zod';

const uploadReceipt = z.object({ attachment: z.object({ id: z.string() }) });
const nativeMetadata = z.record(z.string(), z.unknown());
const frozenArtifacts = z.array(z.custom<Artifact>(value => artifactMetadata.safeParse(value).success));

type Source = NonNullable<BoardEntry['source']>;
type Pending = {
  actor: string;
  channel: string;
  message: string;
  discord_id: string;
  native: string;
  name: string;
  hash: string;
  bytes: Uint8Array;
};
export const managedUploadTables = `CREATE TABLE IF NOT EXISTS board_pending_discord_upload (
  forum TEXT NOT NULL,ticket TEXT NOT NULL,actor TEXT NOT NULL,channel TEXT NOT NULL,message TEXT NOT NULL,
  discord_id TEXT NOT NULL,native TEXT NOT NULL,name TEXT NOT NULL,hash TEXT NOT NULL,bytes BLOB NOT NULL,
  PRIMARY KEY(forum,ticket));
CREATE TABLE IF NOT EXISTS board_managed_uploads (
  forum TEXT,ticket TEXT,actor TEXT,name TEXT,hash TEXT,native TEXT,
  PRIMARY KEY(forum,ticket,actor,name,hash));
CREATE TABLE IF NOT EXISTS board_managed_reply_inputs (
  forum TEXT,ticket TEXT,actor TEXT,request TEXT,digest TEXT NOT NULL,binding TEXT NOT NULL,files TEXT NOT NULL,PRIMARY KEY(forum,ticket,actor,request));`;

function validateUpload(file: UploadFile, limits: ArtifactConfig) {
  const { data, name, hash, size } = file;
  if (
    !limits.enabled ||
    !nativeFileName(name) ||
    size !== data.length ||
    !size ||
    size > Math.min(4 * 1024 * 1024, limits.maxFileBytes, limits.maxTotalBytes) ||
    sha256Hex(data) !== hash
  )
    throw new Error('The evidence exceeds the native upload limit or has invalid metadata.');
}

type ReplyBinding = { channel: string | null; boundary?: string; scope?: TaskScope; observation?: string };

export type ManagedUploads = Awaited<ReturnType<typeof openManagedUploads>>;
export async function openManagedUploads(
  store: Store, forum: string, ticket: string, secret: string, writer: string, native: BoardAuthority
) {
  const attachments = join(writer, 'local', 'board', 'attachments');
  const complete = (id: string) => existsSync(join(attachments, id + '.json.type'));
  // Reserving a native ID per observed file lets a retry finish its interrupted blob or metadata write in place.
  function reservedId(f: Omit<Pending, 'native' | 'bytes'>) {
    const identity = ['discord-upload', forum, ticket, f.actor, f.channel, f.message, f.discord_id, f.name, f.hash];
    const bytes = createHmac('sha256', secret).update(JSON.stringify(identity)).digest().subarray(0, 16);
    bytes[0] = bytes[0]! & 127; // A hyphen is not a valid first character of an A2 attachment ID. A clear top bit yields a letter there.
    return bytes.toString('base64url');
  }
  const upload = (actor: string, name: string, data: Uint8Array, id?: string) => {
    const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    const type = detectMediaFormat(bytes)?.mimeType ?? 'application/octet-stream';
    return native.upload(actor, {
      method: 'POST', headers: { 'x-board-filename': encodeURIComponent(name), 'content-type': type },
      body: new Uint8Array(data)
    }, id);
  };
  async function read(actor: string, id: string, expected: Pick<Artifact, 'name' | 'hash' | 'size'>, mismatch: string) {
    const file = await verifiedNativeUpload(writer, native, id, () => actor);
    if (!matchesNativeUpload(file, expected)) throw new Error(mismatch);
    return file;
  }
  async function finish(f: Pending) {
    if (
      reservedId(f) !== f.native ||
      !nativeFileName(f.name) ||
      sha256Hex(f.bytes) !== f.hash
    )
      throw new Error('The pending Discord upload changed.');
    if (!complete(f.native)) {
      const r = await upload(f.actor, f.name, f.bytes, f.native);
      if (!r.ok || uploadReceipt.safeParse(await r.json()).data?.attachment.id !== f.native)
        throw new Error('Could not confirm the reserved Discord upload (HTTP ' + r.status + ').');
    }
    const saved = await read(f.actor, f.native, { name: f.name, hash: f.hash, size: f.bytes.length },
      'The native file differs from the observed Discord attachment.');
    store.db
      .query('DELETE FROM board_pending_discord_upload WHERE forum=? AND ticket=? AND native=?')
      .run(forum, ticket, f.native);
    return saved.type;
  }
  async function stageObserved(actor: string, file: UploadFile, source: Source) {
    const { name, hash, kind, size, discordId } = file;
    if (!discordId || !/^\d{1,20}$/.test(discordId) || !source.attachmentIds?.includes(discordId))
      throw new Error('The file is outside the observed Discord attachment list.');
    const origin = { actor, channel: source.channel, message: source.message, discord_id: discordId, name, hash };
    const id = reservedId(origin);
    if (!complete(id))
      store.db
        .query(
          `INSERT INTO board_pending_discord_upload
      (forum,ticket,actor,channel,message,discord_id,native,name,hash,bytes) VALUES(?,?,?,?,?,?,?,?,?,?)`
        )
        .run(forum, ticket, actor, source.channel, source.message, discordId, id, name, hash, file.data);
    const type = await finish({ ...origin, native: id, bytes: file.data });
    return { native: id, type, artifact: { name, hash, kind, size, discordId } };
  }
  async function stage(actor: string, file: UploadFile, limits: ArtifactConfig, source?: Source) {
    const { data, name, hash, kind, size } = file;
    validateUpload(file, limits);
    if (source && file.discordId) return stageObserved(actor, file, source);
    const key = [forum, ticket, actor, name, hash] as const;
    const row = store.db
      .query<
        { native: string | null },
        [string, string, string, string, string]
      >('SELECT native FROM board_managed_uploads WHERE forum=? AND ticket=? AND actor=? AND name=? AND hash=?')
      .get(...key);
    let id = row?.native;
    if (row && !id) {
      // The stock uploader chooses the ID. Inspect its inventory after an uncertain response.
      for (const candidate of await uploadIds(writer)) {
        const raw = await readFile(join(attachments, candidate + '.json'), 'utf8');
        const meta = nativeMetadata.parse(JSON.parse(raw));
        if (meta.uploadedBy !== boardPrincipal(actor) || meta.name !== name || meta.size !== size) continue;
        const saved = await verifiedNativeUpload(writer, native, candidate, () => actor);
        if (saved.digest === hash) {
          id = candidate;
          break;
        }
      }
    }
    if (!id) {
      if (!row)
        store.db.query('INSERT INTO board_managed_uploads(forum,ticket,actor,name,hash) VALUES(?,?,?,?,?)').run(...key);
      const uploaded = await upload(actor, name, data);
      if (!uploaded.ok) throw new Error('Native evidence upload returned HTTP ' + uploaded.status);
      id = uploadReceipt.parse(await uploaded.json()).attachment.id;
    }
    const saved = await read(actor, id, file, 'The native attachment differs from the supplied evidence.');
    if (row?.native !== id)
      store.db
        .query('UPDATE board_managed_uploads SET native=? WHERE forum=? AND ticket=? AND actor=? AND name=? AND hash=?')
        .run(id, ...key);
    return { native: id, artifact: { name, hash, kind, size }, type: saved.type };
  }
  // Freeze the selected file before the upload service can accept it and lose the acknowledgement.
  async function freeze(
    actor: string, request: string, digest: string, binding: ReplyBinding, loadFiles: () => Promise<UploadFile[]>, limits: ArtifactConfig
  ) {
    const key = [forum, ticket, actor, request] as const;
    const prior = store.db
      .query<
        { digest: string; binding: string; files: string },
        [string, string, string, string]
      >('SELECT digest,binding,files FROM board_managed_reply_inputs WHERE forum=? AND ticket=? AND actor=? AND request=?')
      .get(...key);
    const audience = JSON.stringify(binding);
    if (prior) {
      if (prior.digest !== digest || prior.binding !== audience)
        throw new Error('The original evidence request or audience has changed.');
      const expected = frozenArtifacts.parse(JSON.parse(prior.files));
      const saved = expected.map((a) => ({ ...a, data: store.artifactBlob(a.hash) }));
      if (saved.every((f): f is UploadFile => f.data !== undefined)) return saved;
      const files = await loadFiles();
      if (
        !isDeepStrictEqual(
          expected,
          files.map(({ data, ...f }) => f)
        )
      )
        throw new Error('The original evidence bytes are unavailable.');
      return files;
    }
    const files = await loadFiles();
    if (files.length)
      store.db
        .transaction(() => {
          const metadata = files.map(({ data, ...f }) => f);
          for (const f of files) {
            validateUpload(f, limits);
            const pin = 'native-upload:' + JSON.stringify([forum, ticket, actor, f.name, f.hash]);
            retainBoardFile(store, pin, pin, f, limits);
          }
          store.db
            .query(
              'INSERT INTO board_managed_reply_inputs(forum,ticket,actor,request,digest,binding,files) VALUES(?,?,?,?,?,?,?)'
            )
            .run(...key, digest, audience, JSON.stringify(metadata));
        })
        .immediate();
    return files;
  }
  const f = store.db
    .query<Pending, [string, string]>('SELECT * FROM board_pending_discord_upload WHERE forum=? AND ticket=?')
    .get(forum, ticket);
  if (f) await finish(f);
  return { freeze, stage, read };
}
