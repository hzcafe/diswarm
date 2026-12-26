import { ProfileActivity, profileActor } from './board-profiles.js';
import { ChannelAnalytics } from './board-channel-analytics.js';
import { checkAnalyticsWindow } from './board-analytics-window.js';
import { channelMessagePages } from './board-channel-export.js';
import type { SpaceCore } from './board-spaces-core.js';
import { use } from './board-spaces-access.js';
import { channelAccess, channelPages, readableChannels } from './board-spaces-native.js';
import { uploads } from './board-spaces-transfer.js';
import { denied, display, exact, type NativeRequest, type Scoped, type SpaceReader } from './board-spaces-types.js';

export type ProfileArgs = { reader: SpaceReader; name: string; target: string; origin?: string; context?: string; requestSignal?: AbortSignal };
export type AnalyticsArgs = { member: string; name: string; path: string | undefined; from: number; to: number; signal?: AbortSignal };

async function channelActivity(api: Scoped['api'], path: string, activity: ProfileActivity, signal: AbortSignal) {
  for await (const rows of channelMessagePages(api, path)) {
    signal.throwIfAborted();
    for (const m of rows) activity.add(display(m.by.principal), path, Date.parse(m.createdAt),m.by.profile);
  }
}
async function collectActivity(api: Scoped['api'], activity: ProfileActivity, signal: AbortSignal) {
  const paths: string[] = [];
  for await (const channels of channelPages(api, { signal })) {
    for (const { path } of channels) {
      await channelAccess(api, path);
      paths.push(path);
      await channelActivity(api, path, activity, signal);
    }
  }
  return paths;
}
type ProfileView = { reader: SpaceReader; target: string; origin?: string; context?: string };
async function profileIn(core: SpaceCore, { api, who }: Scoped, view: ProfileView, signal: AbortSignal) {
  const { reader, target, origin, context } = view;
  if (origin) await channelAccess(api, exact(origin));
  const actor = target === 'me' ? who.actor : target;
  if (!profileActor(actor)) throw denied();
  const activity = new ProfileActivity(actor);
  const paths = await collectActivity(api, activity, signal);
  const label = await core.board.profiles.visibleName(who.actor, actor, activity.authors);
  if (context && !(await core.board.postAccess(who.member, context, 'read'))) throw denied();
  for (const path of paths) await channelAccess(api, path);
  if (origin) await channelAccess(api, origin);
  await core.check(reader, 'read');
  signal.throwIfAborted();
  return core.board.profiles.view(who.actor, actor, { authors: activity.authors, activity: activity.result(), label });
}
export function profile(core: SpaceCore, { reader, name, target, origin, context, requestSignal }: ProfileArgs) {
  return core.board.analytics.queue.run(
    (signal) => use(core, { reader, name, mode: 'read' }, (scope) => profileIn(core, scope, { reader, target, origin, context }, signal)),
    requestSignal
  );
}
export function analytics(core: SpaceCore, { member, name, path, from, to, signal }: AnalyticsArgs) {
  if(!core.operators.includes(member)) throw denied();
  checkAnalyticsWindow(from,to);
  if(path!==undefined) exact(path);
  return core.board.analytics.queue.run(scoped=>use(core,{ reader: {member}, name, mode: 'read' },async ({space,api:read})=>{
    const api:NativeRequest=<T>(route:string)=>{scoped.throwIfAborted();return read<T>(route);};
    const enrolled=core.store.db.query<{agent:string},[string]>('SELECT agent FROM board_agents WHERE forum=?').all(core.forum).map(a=>'agent:'+a.agent);
    const result = new ChannelAnalytics(from, to, enrolled, api);
    const paths = path === undefined ? await readableChannels(api) : new Set([path]);
    for(const channel of paths) {
      await channelAccess(api,channel);
      const archived = await core.imported.archive(core.imported.receipt(space.id, channel));
      await result.channel(channel, uploads(core, space.id, channel), archived);
    }
    for(const channel of paths)await channelAccess(api,channel);
    scoped.throwIfAborted();
    return result.result();
  }),signal);
}
