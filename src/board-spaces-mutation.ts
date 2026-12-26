import { randomUUID } from 'node:crypto';
import type { GrantView } from '@vercel/board';
import { sha256Json } from './digest.js';
import type { SpaceCore } from './board-spaces-core.js';
import { native, occupied, privateChannelGrants, recoverSchedule, sameGrant } from './board-spaces-native.js';
import { digestRequest, type NativeRequest, type Prepared, type Scoped, type SpaceWrite } from './board-spaces-types.js';

type Pending = { actor: string; request: string; phase: string };
type Settling = { core: SpaceCore; scope: Scoped; grants: GrantView[] };

async function settleChannel({ core, scope, grants }: Settling, actor: string, path: string) {
  if (!privateChannelGrants(grants, actor, path + '/')) return undefined;
  const api: NativeRequest = (url, body) => native(scope.authority, actor, url, body);
  if (await occupied(api, path)) return { channel: path, private: true };
  if (!actor.startsWith('discord:') || !(await core.board.postAccess(actor.slice(8), core.forum, 'write'))) return undefined;
  // Finish the already-closed empty channel with the original, still-authorized creator.
  await api('/channels', { path });
  return { channel: path, private: true };
}

async function settledOutcome(settling: Settling, previous: Pending, write: Prepared<SpaceWrite>): Promise<unknown> {
  const { scope, grants } = settling;
  const [verb, path] = write;
  if (verb === 'grant') {
    const [, , target, ...rights] = write;
    const found = grants.find((g) => sameGrant(g, target, path, rights));
    return found ? { id: found.id, target, pattern: path, can: rights } : undefined;
  }
  if (verb === 'schedule') {
    if (!path || !write[2]) return undefined;
    const system = 'space:' + scope.space.id;
    return recoverSchedule((url, body) => native(scope.authority, system, url, body), previous.actor, path, write[2]);
  }
  if (verb === 'revoke') return grants.some((g) => g.id === path) ? undefined : { revoked: path };
  if (verb === 'channel' && path) return settleChannel(settling, previous.actor, path);
  return undefined;
}

// Observe earlier accepted administrative writes before a later operation can erase their evidence.
// Native posts have a stable client ID; native grants are assigned an ID only after creation.
export async function settle(core: SpaceCore, scope: Scoped, request: string) {
  const pending = core.store.db
    .query<Pending, string[]>(
      `SELECT actor,request,phase FROM board_space_requests
      WHERE space=? AND (actor!=? OR request!=?) AND result IS NULL AND phase NOT IN ('new','superseded')
      AND phase NOT LIKE '["post",%'`
    )
    .all(scope.space.id, scope.who.actor, request);
  if (!pending.length) return;
  const { grants } = await native<{ grants: GrantView[] }>(scope.authority, 'space:' + scope.space.id, '/grants');
  for (const previous of pending) {
    const write: Prepared<SpaceWrite> = JSON.parse(previous.phase);
    const outcome = await settledOutcome({ core, scope, grants }, previous, write);
    core.store.db
      .query('UPDATE board_space_requests SET phase=?,result=? WHERE space=? AND actor=? AND request=?')
      .run(
        write[0] === 'schedule' && outcome === undefined ? 'new' : 'superseded',
        outcome === undefined ? null : JSON.stringify(outcome),
        scope.space.id,
        previous.actor,
        previous.request
      );
  }
}

const advancesPolicy = (args: SpaceWrite) =>
  args[0] === 'grant' || args[0] === 'revoke' || (args[0] === 'channel' && args[2] === 'true');

type Apply<R extends SpaceWrite, T> = (saved: Prepared<R> | undefined, prepare: (recovery: Prepared<R>) => void) => Promise<T>;

function savedRequest(core: SpaceCore, keys: [string, string, string]) {
  const prev = core.store.db
    .query<
      { digest: string; phase: string; result: string | null },
      string[]
    >('SELECT digest,phase,result FROM board_space_requests WHERE space=? AND actor=? AND request=?')
    .get(...keys);
  if (!prev) throw new Error('The request record is missing.');
  return prev;
}

export async function mutation<R extends SpaceWrite, T>(
  core: SpaceCore,
  scope: Scoped,
  { request, args }: { request: string; args: R },
  apply: Apply<R, T>
): Promise<T> {
  const keys: [string, string, string] = [scope.space.id, scope.who.actor, digestRequest(request)];
  const digest = sha256Json(args);
  if (advancesPolicy(args)) core.advancePolicy(scope.space.id);
  await settle(core, scope, keys[2]);
  const initialPhase = args[0] === 'post' || args[0] === 'mention' ? JSON.stringify(['post', 'dx-' + randomUUID()]) : 'new';
  core.store.db
    .query('INSERT OR IGNORE INTO board_space_requests(space,actor,request,digest,phase) VALUES(?,?,?,?,?)')
    .run(...keys, digest, initialPhase);
  const prev = savedRequest(core, keys);
  if (prev.digest !== digest) throw new Error('This request ID was already used with different input.');
  if (prev.result !== null) {
    const done: T = JSON.parse(prev.result);
    return done;
  }
  if (prev.phase === 'superseded')
    {throw new Error(
      'Another operation followed an interrupted request. Inspect the current channel and grants before trying again with a new request ID.'
    );}
  const prepare = (recovery: Prepared<R>) =>
    core.store.db
      .query('UPDATE board_space_requests SET phase=? WHERE space=? AND actor=? AND request=?')
      .run(JSON.stringify(recovery), ...keys);
  const result = await apply(prev.phase === 'new' ? undefined : JSON.parse(prev.phase), prepare);
  core.store.db
    .query('UPDATE board_space_requests SET result=? WHERE space=? AND actor=? AND request=?')
    .run(JSON.stringify(result), ...keys);
  return result;
}
