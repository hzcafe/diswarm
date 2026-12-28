import type { FileHandle } from 'node:fs/promises';
import type { MessageView } from '@vercel/board';
import { sha256Json } from './digest.js';
import { archivedMessage } from './board-channel-archive.js';
import { exportChannel, exportMessages, exportReactionTimes } from './board-channel-export.js';
import { historyDocumentChoice } from './board-channel-history.js';
import { bundleCounts, readBundle } from './msgboard-bundle.js';
import type { SpaceCore } from './board-spaces-core.js';
import { use } from './board-spaces-access.js';
import { channelAccess, nativeGrants, occupied, publishedAttachment } from './board-spaces-native.js';
import { denied, display, type Scoped, type SpaceReader } from './board-spaces-types.js';

type ExportRequest = { reader: SpaceReader; name: string; path: string; confirmation?: string; post?: string };
export type ExportArgs = { reader: SpaceReader; name: string; path: string; confirmation: string; post?: string };
export type TransferArgs = { reader: SpaceReader; name: string; path: string; digest: string; confirmation?: string; keepDoc?: boolean };
type Manifest = Awaited<ReturnType<typeof readBundle>>;
type Receipt = ReturnType<SpaceCore['imported']['receipt']>;

export function uploads(core: SpaceCore, space: string, channel: string) {
  const query = core.store.db.query<{ actor: string; created: number }, [string, string, string]>(
    'SELECT actor,created FROM board_space_uploads WHERE space=? AND channel=? AND id=? AND actor IS NOT NULL'
  );
  return (id: string) => query.get(space, channel, id);
}
const coversPath = (pattern: string, path: string) =>
  pattern === '*' || path === pattern || (pattern.endsWith('/') && (path === pattern.slice(0, -1) || path.startsWith(pattern)));
async function transferTarget(core: SpaceCore, scope: Scoped, path: string) {
  const { who, api, me } = scope;
  await channelAccess(api, path, 'manage');
  if (!core.operators.includes(who.member) || !me.can['*']?.includes('manage')) throw denied();
  if (!(await occupied(api, path))) throw denied();
  const privateChannel = (await nativeGrants(api)).some(
    (g) =>
      g.principals.some((p) => p.kind === 'everyone') &&
      Object.entries(g.can).some(
        ([pattern, rights]) => coversPath(pattern, path) && Array.isArray(rights) && !rights.includes('read')
      )
  );
  if (privateChannel) throw new Error('History transfer requires a shared channel.');
}
async function capture(core: SpaceCore, scope: Scoped, { path, post }: ExportRequest) {
  await transferTarget(core, scope, path);
  await core.requirePostRead(scope.who.member, post);
  const live = await exportMessages(scope.api, path);
  const receipt = core.imported.receipt(scope.space.id, path);
  const revision = sha256Json([
    scope.space.id,
    scope.who.actor,
    receipt?.digest,
    receipt?.document,
    live.map((m) => [m.id, m.version])
  ]);
  return { live, receipt, revision };
}
function transferChannel(core: SpaceCore, space: string, path: string) {
  const channelKey = Number.parseInt(sha256Json([space, path]).slice(0, 13), 16) || 1;
  core.store.db
    .query('INSERT OR IGNORE INTO board_transfer_channels(id,space,path) VALUES(?,?,?)')
    .run(channelKey, space, path);
  const channel = core.store.db
    .query<{ id: number }, [string, string]>('SELECT id FROM board_transfer_channels WHERE space=? AND path=?')
    .get(space, path);
  if (!channel) throw new Error('The channel transfer identity conflicts with another channel.');
  return channel.id;
}
async function exportState(core: SpaceCore, scope: Scoped, request: ExportRequest) {
  const { path } = request;
  const current = await capture(core, scope, request);
  const { space, who } = scope;
  const source = {
    board_id: space.id.replaceAll('-', ''),
    channel_id: transferChannel(core, space.id, path),
    channel_name: path,
    board_url: 'https://diswarm.invalid/boards/' + space.id
  };
  const times = await exportReactionTimes(scope.api, path, current.live);
  const upload = uploads(core, space.id, path);
  const published = new Set(current.live.flatMap((m) => m.attachments.map((f) => f.id)));
  const provenance = new Map([...published].map((id) => [id, upload(id)]));
  return { ...current, source, times, provenance, id: space.id, actor: who.actor };
}
async function channelExport(core: SpaceCore, request: ExportRequest) {
  const { reader, name, path, confirmation } = request;
  const state = await use(core, { reader, name, mode: 'read' }, (scope) => exportState(core, scope, request));
  const archive = await core.imported.archive(state.receipt);
  const file = (message: string, id: string) =>
    use(core, { reader, name, mode: 'read' }, async (scope) => {
      await transferTarget(core, scope, path);
      if (scope.space.id !== state.id || scope.who.actor !== state.actor) throw denied();
      return (await publishedAttachment(scope, path, message, id)).response;
    });
  // Hashing and ZIP compression run outside the Board writer. Only published bytes from this channel are read.
  const result = await exportChannel(
    {
      source: state.source,
      live: state.live,
      times: state.times,
      actorName: display,
      upload: (id) => state.provenance.get(id) ?? null,
      file
    },
    archive,
    state.actor,
    confirmation
  );
  try {
    await use(core, { reader, name, mode: 'read' }, async (scope) => {
      if ((await capture(core, scope, request)).revision !== state.revision)
        {throw new Error('The channel changed during export. Preview the current export first.');}
    });
    return result;
  } catch (e) {
    await result.file?.handle.close();
    throw e;
  }
}
export async function previewExport(core: SpaceCore, reader: SpaceReader, name: string, path: string) {
  return (await channelExport(core, { reader, name, path })).report;
}
function fileStream(handle: FileHandle) {
  const chunks: AsyncIterator<Uint8Array> = handle.createReadStream()[Symbol.asyncIterator]();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = await chunks.next();
      if (next.done) controller.close();
      else controller.enqueue(next.value);
    },
    async cancel() {
      await chunks.return?.();
    }
  });
}
export async function exportResponse(core: SpaceCore, { reader, name, path, confirmation, post }: ExportArgs) {
  const { file } = await channelExport(core, { reader, name, path, confirmation, post });
  if (!file) throw new Error('Preview the current export first.');
  return new Response(fileStream(file.handle), {
    headers: {
      'content-type': 'application/zip',
      'content-length': String(file.size),
      'x-diswarm-size': String(file.size),
      'x-diswarm-sha256': file.sha
    }
  });
}
async function transferBlockers(core: SpaceCore, scope: Scoped, path: string, stored: { receipt: Receipt; alreadyImported: boolean }) {
  const { space, api } = scope;
  const blockers: string[] = [];
  if (!stored.alreadyImported && core.archives.state(space.id,path).archived) blockers.push(archivedMessage);
  if (stored.receipt && !stored.alreadyImported) blockers.push('This channel already holds a different history import.');
  if (!stored.receipt) {
    const live = await api<{ messages: MessageView[] }>(
      '/messages?' + new URLSearchParams({ channel: path, after: '0', limit: '1' })
    );
    if (live.messages.length) blockers.push('Initial import requires an empty shared channel.');
  }
  return blockers;
}
function bundleReport(m: Manifest) {
  return {
    source: m.source,
    counts: bundleCounts(m),
    authors: m.principals.map((p) => ({
      handle: p.external_id,
      type: p.identity_type,
      sourceId: p.id,
      historicalOnly: true
    })),
    files: [
      ...m.attachments.map((f) => ({ name: f.filename || f.id, size: f.size, sha256: f.sha256 })),
      ...m.storage_files.map((f) => ({ name: f.path, ownerId: f.owner_id, size: f.size, sha256: f.sha256 }))
    ]
  };
}
type Transfer = { reader: SpaceReader; path: string; digest: string; confirmation?: string; keepDoc: boolean; boardId: string; m: Manifest };
async function applyTransfer(core: SpaceCore, scope: Scoped, transfer: Transfer) {
  const { reader, path, digest, confirmation, keepDoc, boardId, m } = transfer;
  const { space, who } = scope;
  if (space.id !== boardId) throw denied();
  await transferTarget(core, scope, path);
  const receipt = core.imported.receipt(space.id, path);
  const alreadyImported = receipt?.digest === digest;
  const blockers = await transferBlockers(core, scope, path, { receipt, alreadyImported });
  const expected = sha256Json(['msgboard-channel-v1', core.forum, space.id, path, who.actor, digest, keepDoc]);
  await core.check(reader, 'write');
  if (confirmation !== undefined) {
    if (confirmation !== expected) throw new Error('Preview this bundle for this channel and actor first.');
    if (blockers.length) throw new Error(blockers.join(' '));
    if (!alreadyImported) core.imported.apply(space.id, path, { digest, operator: who.actor, manifest: m, keepDoc });
  }
  const { source, counts, authors, files } = bundleReport(m);
  return {
    digest, source, board: space.name, channel: path, counts, expected, blockers, alreadyImported,
    applied: confirmation !== undefined && !alreadyImported,
    authors, files,
    document: alreadyImported ? receipt.document : historyDocumentChoice(m, keepDoc)
  };
}
export async function transferHistory(core: SpaceCore, { reader, name, path, digest, confirmation, keepDoc = false }: TransferArgs) {
  const boardId = await use(core, { reader, name, mode: 'write' }, async (scope) => {
    await transferTarget(core, scope, path);
    return scope.space.id;
  });
  // Checksum outside the Board lock: a large bundle takes long enough to stall other writers.
  const m = await readBundle(core.dir, core.forum, digest);
  return use(core, { reader, name, mode: 'write' }, (scope) =>
    applyTransfer(core, scope, { reader, path, digest, confirmation, keepDoc, boardId, m }));
}
