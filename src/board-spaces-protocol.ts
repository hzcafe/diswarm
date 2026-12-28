import { archivedMessage } from './board-channel-archive.js';
import { integrationPolicy } from './board-installations.js';
import type { WorkerCall, WorkerConnection } from './board-protocol.js';
import type { SpaceCore } from './board-spaces-core.js';
import { use } from './board-spaces-access.js';
import { settle } from './board-spaces-mutation.js';
import { channelAccess, exactMessage, scheduleList } from './board-spaces-native.js';
import { denied, type Scoped } from './board-spaces-types.js';

type Init = Pick<Request, 'method' | 'headers' | 'signal'>;
type Exchange = { core: SpaceCore; reader: WorkerConnection; init: Init; call: WorkerCall; scope: Scoped };

function scheduleReply({ reader, call }: Exchange) {
  const { channel } = reader;
  const { query, data } = call;
  if (query?.has('channel') && query.get('channel') !== channel) throw denied();
  if (data?.channel !== undefined && data.channel !== channel) throw denied();
  return data?.re ?? query?.get('re');
}

async function checkScheduleRoute(exchanged: Exchange) {
  const { reader: { channel }, call: { query }, scope } = exchanged;
  const re = scheduleReply(exchanged);
  if (typeof re === 'string' && re) await exactMessage(scope.api, channel, re);
  query?.set('channel', channel);
}

async function checkCancel({ reader, scope }: Exchange) {
  const scheduleId = reader.route.split('/')[2];
  if (!(await scheduleList(scope.api, reader.channel, undefined, true)).some((s) => s.id === scheduleId))
    {throw denied();}
}

function policyRefusal({ reader, call, scope }: Exchange) {
  if (!scope.service) return undefined;
  const denial = integrationPolicy(scope.service.installation, reader.route, call.data ?? null);
  return denial ? Response.json({ error: { code: 'forbidden', message: denial } }, { status: 403 }) : undefined;
}

function refusal(exchanged: Exchange) {
  const { core, reader, call } = exchanged;
  const { id, channel, operation } = reader;
  const { data, files = [] } = call;
  const refused = policyRefusal(exchanged);
  if (refused) return refused;
  const staged = core.store.db.query('SELECT 1 FROM board_space_uploads WHERE space=? AND channel=? AND id=?');
  for (const file of files) if (!staged.get(id, channel, file)) throw denied();
  // Receipts, acknowledgements and schedule cancellation can settle work already delivered.
  // A repeated message with a stable ID is resolved by the native idempotency check before middleware.
  const needsOpen = operation === 'write' || (operation === 'publish' && typeof data?.id !== 'string');
  if (needsOpen && core.archives.state(id, channel).archived)
    {return Response.json({error:{code:'channel_archived',message:archivedMessage}}, {status:409});}
  return undefined;
}

function record({ core, reader, init, call, scope }: Exchange, path: string, response: Response, bytes: ArrayBuffer) {
  const { id, channel, route, operation } = reader;
  if (scope.service && response.ok) core.installations.observe({ space: id, grant: scope.service.grant }, operation, { path: route, body: call.data, response: bytes });
  if (
    init.method === 'POST' &&
    response.ok &&
    (path !== '/tasks/claim' || JSON.parse(new TextDecoder().decode(bytes)).task)
  )
    {core.board.spaceChanged(id);}
  if (operation !== 'read' && path === '/attachments' && response.ok) {
    const file = JSON.parse(new TextDecoder().decode(bytes)).attachment.id;
    core.store.db
      .query('INSERT INTO board_space_uploads(space,id,channel,actor,created) VALUES(?,?,?,?,?)')
      .run(id, file, channel, scope.who.actor, Date.now() / 1000);
  }
}

async function exchange(exchanged: Exchange) {
  const { core, reader, init, call, scope } = exchanged;
  const { id, channel, route, operation } = reader;
  if (scope.space.id !== id) throw denied();
  await channelAccess(scope.api, channel);
  if (route === '/schedules') await checkScheduleRoute(exchanged);
  if (operation === 'cancel') await checkCancel(exchanged);
  const refused = refusal(exchanged);
  if (refused) return refused;
  if (operation !== 'read') {
    await settle(core, scope, '');
    await core.check(reader, 'write');
  }
  init.signal.throwIfAborted();
  const path = call.query?.size ? route + '?' + call.query : route;
  const response = await scope.authority.request(scope.who.actor, path, { ...init, body: call.body });
  // Materialize bytes while the authority is open. use() rechecks the member and key before release.
  const bytes = await response.arrayBuffer();
  record(exchanged, path, response, bytes);
  const headers = new Headers(response.headers);
  headers.set('cache-control', 'private, no-store');
  return new Response(bytes, { status: response.status, headers });
}

export async function protocol(core: SpaceCore, reader: WorkerConnection, init: Init, call: WorkerCall) {
  const row = core.store.db
    .query<{ name: string }, [string, string]>('SELECT name FROM board_spaces WHERE forum=? AND id=? AND ready=1')
    .get(core.forum, reader.id);
  if (!row) throw denied();
  const mode = reader.operation !== 'read' ? 'write' : 'read';
  return use(core, { reader, name: row.name, mode, binding: reader.binding }, (scope) =>
    exchange({ core, reader, init, call, scope }));
}
