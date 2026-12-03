import { createHash, createHmac } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { openBoardAuthority } from './board-authority.js';
import type { BoardEntry } from './board.js';
import { nativeFileName, verifiedNativeUpload } from './board-recovered-files.js';
import { detectMediaFormat } from './inbound-media.js';
import type { Store } from './store.js';
import type { UploadFile } from './types.js';

type Native = Awaited<ReturnType<typeof openBoardAuthority>>;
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
export const discordUploadTable = `CREATE TABLE IF NOT EXISTS board_pending_discord_upload (
  forum TEXT NOT NULL,ticket TEXT NOT NULL,actor TEXT NOT NULL,channel TEXT NOT NULL,message TEXT NOT NULL,
  discord_id TEXT NOT NULL,native TEXT NOT NULL,name TEXT NOT NULL,hash TEXT NOT NULL,bytes BLOB NOT NULL,
  PRIMARY KEY(forum,ticket));`;

// The native API normally allocates 128 random bits. Reserve an ID under the writer secret for this
// exact source and content, so a retry can finish fsBlob's interrupted data or metadata write in place.
function uploadId(secret: string, forum: string, ticket: string, f: Omit<Pending, 'native' | 'bytes'>) {
  const bytes = createHmac('sha256', secret)
    .update(
      JSON.stringify(['discord-upload', forum, ticket, f.actor, f.channel, f.message, f.discord_id, f.name, f.hash])
    )
    .digest()
    .subarray(0, 16);
  bytes[0] = bytes[0]! & 127; // A2 attachment IDs cannot begin with a hyphen.
  return bytes.toString('base64url');
}
const complete = (writer: string, id: string) =>
  existsSync(join(writer, 'local', 'board', 'attachments', id + '.json.type'));

async function finish(
  store: Store,
  forum: string,
  ticket: string,
  secret: string,
  writer: string,
  native: Native,
  f: Pending
) {
  if (
    uploadId(secret, forum, ticket, f) !== f.native ||
    !nativeFileName(f.name) ||
    createHash('sha256').update(f.bytes).digest('hex') !== f.hash
  )
    throw new Error('The pending Discord upload changed.');
  if (!complete(writer, f.native)) {
    const r = await native.upload(
      f.actor,
      {
        method: 'POST',
        headers: {
          'x-board-filename': encodeURIComponent(f.name),
          'content-type': detectMediaFormat(Buffer.from(f.bytes))?.mimeType ?? 'application/octet-stream'
        },
        body: new Uint8Array(f.bytes)
      },
      f.native
    );
    if (!r.ok || (await r.json()).attachment.id !== f.native)
      throw new Error('Could not confirm the reserved Discord upload (HTTP ' + r.status + ').');
  }
  const saved = await verifiedNativeUpload(writer, native, f.native, () => f.actor);
  if (saved.digest !== f.hash || saved.name !== f.name || saved.bytes.length !== f.bytes.length)
    throw new Error('The native file differs from the observed Discord attachment.');
  store.db
    .query('DELETE FROM board_pending_discord_upload WHERE forum=? AND ticket=? AND native=?')
    .run(forum, ticket, f.native);
  return saved.type;
}

export async function recoverDiscordUpload(
  store: Store,
  forum: string,
  ticket: string,
  secret: string,
  writer: string,
  native: Native
) {
  const f = store.db
    .query<Pending, [string, string]>('SELECT * FROM board_pending_discord_upload WHERE forum=? AND ticket=?')
    .get(forum, ticket);
  if (f) await finish(store, forum, ticket, secret, writer, native, f);
}

export async function stageDiscordUpload(
  store: Store,
  forum: string,
  ticket: string,
  actor: string,
  file: UploadFile,
  native: Native,
  writer: string,
  secret: string,
  source: Source
) {
  const { name, hash, kind, size, discordId } = file;
  if (!discordId || !/^\d{1,20}$/.test(discordId) || !source.attachmentIds?.includes(discordId))
    throw new Error('The file is outside the observed Discord attachment list.');
  const origin = { actor, channel: source.channel, message: source.message, discord_id: discordId, name, hash };
  const id = uploadId(secret, forum, ticket, origin);
  if (!complete(writer, id))
    store.db
      .query(
        `INSERT INTO board_pending_discord_upload
    (forum,ticket,actor,channel,message,discord_id,native,name,hash,bytes) VALUES(?,?,?,?,?,?,?,?,?,?)`
      )
      .run(forum, ticket, actor, source.channel, source.message, discordId, id, name, hash, file.data);
  const type = await finish(store, forum, ticket, secret, writer, native, { ...origin, native: id, bytes: file.data });
  return { native: id, type, artifact: { name, hash, kind, size, discordId } };
}
