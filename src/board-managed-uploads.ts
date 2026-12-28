import { wireValue } from './validation.js';
import { createHmac } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { sha256Hex } from './digest.js';
import { boardPrincipal, nativeUpload, type BoardAuthority } from './board-authority.js';
import type { BoardEntry, TaskScope } from './board.js';
import { fitsNativeUpload, nativeFileName, verifiedNativeUpload, matchesNativeUpload, uploadIds } from './board-recovered-files.js';
import { nativeMimeType } from './media-format.js';
import { retainBoardFile } from './artifacts.js';
import type { ArtifactConfig } from './config.js';
import type { Store } from './store.js';
import { artifactMetadata, type Artifact, type UploadFile } from './types.js';
import { z } from 'zod';

const uploadReceipt = z.object({ attachment: z.object({ id: z.string() }) });
const nativeMetadata = z.record(z.string(), z.unknown());
const frozenArtifacts = z.array(wireValue(artifactMetadata));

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
    !fitsNativeUpload(name, size) ||
    size !== data.length ||
    size > Math.min(limits.maxFileBytes, limits.maxTotalBytes) ||
    sha256Hex(data) !== hash
  )
    {throw new Error('The evidence exceeds the native upload limit or has invalid metadata.');}
}

type ReplyBinding = { channel: string | null; boundary?: string; scope?: TaskScope; observation?: string };

export type UploadSession = { store: Store; forum: string; ticket: string; secret: string; writer: string; native: BoardAuthority };
export type FrozenInput = { digest: string; binding: ReplyBinding; loadFiles: () => Promise<UploadFile[]>; limits: ArtifactConfig };
type Expected = Pick<Artifact, 'name' | 'hash' | 'size'>;
type UploadKey = readonly [string, string, string, string, string];

const withoutData = (files: UploadFile[]) => files.map(({ data: _data, ...f }) => f);

class ManagedUploadSession {
  private readonly attachments: string;
  constructor(private readonly s: UploadSession) {
    this.attachments = join(s.writer, 'local', 'board', 'attachments');
  }
  private complete(id: string) {
    return existsSync(join(this.attachments, id + '.json.type'));
  }
  // Reserving a native ID per observed file lets a retry finish its interrupted blob or metadata write in place.
  private reservedId(f: Omit<Pending, 'native' | 'bytes'>) {
    const { forum, ticket, secret } = this.s;
    const identity = ['discord-upload', forum, ticket, f.actor, f.channel, f.message, f.discord_id, f.name, f.hash];
    const bytes = createHmac('sha256', secret).update(JSON.stringify(identity)).digest().subarray(0, 16);
    bytes[0] = (bytes[0] ?? 0) & 127; // A hyphen is not a valid first character of an A2 attachment ID. A clear top bit yields a letter there.
    return bytes.toString('base64url');
  }
  private upload(actor: string, name: string, data: Uint8Array, id?: string) {
    return this.s.native.upload(actor, nativeUpload(name, nativeMimeType(data), data), id);
  }
  async read(actor: string, id: string, expected: Expected, mismatch: string) {
    const file = await verifiedNativeUpload(this.s.writer, this.s.native, id, () => actor);
    if (!matchesNativeUpload(file, expected)) throw new Error(mismatch);
    return file;
  }
  async finish(f: Pending) {
    if (
      this.reservedId(f) !== f.native ||
      !nativeFileName(f.name) ||
      sha256Hex(f.bytes) !== f.hash
    )
      {throw new Error('The pending Discord upload changed.');}
    if (!this.complete(f.native)) {
      const r = await this.upload(f.actor, f.name, f.bytes, f.native);
      if (!r.ok || uploadReceipt.safeParse(await r.json()).data?.attachment.id !== f.native)
        {throw new Error('Could not confirm the reserved Discord upload (HTTP ' + r.status + ').');}
    }
    const saved = await this.read(f.actor, f.native, { name: f.name, hash: f.hash, size: f.bytes.length },
      'The native file differs from the observed Discord attachment.');
    this.s.store.db
      .query('DELETE FROM board_pending_discord_upload WHERE forum=? AND ticket=? AND native=?')
      .run(this.s.forum, this.s.ticket, f.native);
    return saved.type;
  }
  private async stageObserved(actor: string, file: UploadFile, source: Source) {
    const { store, forum, ticket } = this.s;
    const { name, hash, kind, size, discordId } = file;
    if (!discordId || !/^\d{1,20}$/.test(discordId) || !source.attachmentIds?.includes(discordId))
      {throw new Error('The file is outside the observed Discord attachment list.');}
    const origin = { actor, channel: source.channel, message: source.message, discord_id: discordId, name, hash };
    const id = this.reservedId(origin);
    if (!this.complete(id))
      {store.db
        .query(
          `INSERT INTO board_pending_discord_upload
      (forum,ticket,actor,channel,message,discord_id,native,name,hash,bytes) VALUES(?,?,?,?,?,?,?,?,?,?)`
        )
        .run(forum, ticket, actor, source.channel, source.message, discordId, id, name, hash, file.data);}
    const type = await this.finish({ ...origin, native: id, bytes: file.data });
    return { native: id, type, artifact: { name, hash, kind, size, discordId } };
  }
  // The stock uploader chooses the ID. Inspect its inventory after an uncertain response.
  private async findUploaded(actor: string, { name, hash, size }: UploadFile) {
    for (const candidate of await uploadIds(this.s.writer)) {
      const raw = await readFile(join(this.attachments, candidate + '.json'), 'utf8');
      const meta = nativeMetadata.parse(JSON.parse(raw));
      if (meta.uploadedBy !== boardPrincipal(actor) || meta.name !== name || meta.size !== size) continue;
      const saved = await verifiedNativeUpload(this.s.writer, this.s.native, candidate, () => actor);
      if (saved.digest === hash) return candidate;
    }
    return undefined;
  }
  private async uploadNew(actor: string, file: UploadFile, key: UploadKey, reserved: boolean) {
    if (!reserved)
      {this.s.store.db.query('INSERT INTO board_managed_uploads(forum,ticket,actor,name,hash) VALUES(?,?,?,?,?)').run(...key);}
    const uploaded = await this.upload(actor, file.name, file.data);
    if (!uploaded.ok) throw new Error('Native evidence upload returned HTTP ' + uploaded.status);
    return uploadReceipt.parse(await uploaded.json()).attachment.id;
  }
  async stage(actor: string, file: UploadFile, limits: ArtifactConfig, source?: Source) {
    const { store, forum, ticket } = this.s;
    const { name, hash, kind, size } = file;
    validateUpload(file, limits);
    if (source && file.discordId) return this.stageObserved(actor, file, source);
    const key = [forum, ticket, actor, name, hash] as const;
    const row = store.db
      .query<
        { native: string | null },
        [string, string, string, string, string]
      >('SELECT native FROM board_managed_uploads WHERE forum=? AND ticket=? AND actor=? AND name=? AND hash=?')
      .get(...key);
    let id = row?.native;
    if (row && !id) id = await this.findUploaded(actor, file);
    id ||= await this.uploadNew(actor, file, key, !!row);
    const saved = await this.read(actor, id, file, 'The native attachment differs from the supplied evidence.');
    if (row?.native !== id)
      {store.db
        .query('UPDATE board_managed_uploads SET native=? WHERE forum=? AND ticket=? AND actor=? AND name=? AND hash=?')
        .run(id, ...key);}
    return { native: id, artifact: { name, hash, kind, size }, type: saved.type };
  }
  private async refrozen(prior: { files: string }, loadFiles: () => Promise<UploadFile[]>) {
    const expected = frozenArtifacts.parse(JSON.parse(prior.files));
    const saved = expected.map((a) => ({ ...a, data: this.s.store.artifactBlob(a.hash) }));
    if (saved.every((f): f is UploadFile => f.data !== undefined)) return saved;
    const files = await loadFiles();
    if (!isDeepStrictEqual(expected, withoutData(files)))
      {throw new Error('The original evidence bytes are unavailable.');}
    return files;
  }
  // Freeze the selected file before the upload service can accept it and lose the acknowledgement.
  async freeze(actor: string, request: string, input: FrozenInput) {
    const { store, forum, ticket } = this.s;
    const { digest, binding, loadFiles, limits } = input;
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
        {throw new Error('The original evidence request or audience has changed.');}
      return this.refrozen(prior, loadFiles);
    }
    const files = await loadFiles();
    if (files.length)
      {store.db
        .transaction(() => {
          const metadata = withoutData(files);
          for (const f of files) {
            validateUpload(f, limits);
            const pin = 'native-upload:' + JSON.stringify([forum, ticket, actor, f.name, f.hash]);
            retainBoardFile(store, { id: pin, delivery: pin, file: f, limits });
          }
          store.db
            .query(
              'INSERT INTO board_managed_reply_inputs(forum,ticket,actor,request,digest,binding,files) VALUES(?,?,?,?,?,?,?)'
            )
            .run(...key, digest, audience, JSON.stringify(metadata));
        })
        .immediate();}
    return files;
  }
}

export type ManagedUploads = ManagedUploadSession;
export async function openManagedUploads(session: UploadSession): Promise<ManagedUploads> {
  const uploads = new ManagedUploadSession(session);
  const f = session.store.db
    .query<Pending, [string, string]>('SELECT * FROM board_pending_discord_upload WHERE forum=? AND ticket=?')
    .get(session.forum, session.ticket);
  if (f) await uploads.finish(f);
  return uploads;
}
