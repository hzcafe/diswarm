import { randomUUID } from 'node:crypto';
import type { Mentioned, MessageView } from '@vercel/board';
import { matchesFields } from './validation.js';
import { sha256Json } from './digest.js';
import { displayProfile, type DisplayProfile } from './board-display-profile.js';
import { mentionGroups } from './board-mention-picker.js';
import { unresolvedTypedNames } from './board-typed-mentions.js';
import { boardPrincipal } from './board-authority.js';
import type { SpaceCore } from './board-spaces-core.js';
import { use, useChannel } from './board-spaces-access.js';
import { mutation } from './board-spaces-mutation.js';
import { channelAccess, exactMessage, nativeGrants, occupied, privateChannelGrants } from './board-spaces-native.js';
import {
  denied, exact, user,
  type PostRequest, type Prepared, type Scoped, type SpacePost, type SpaceReader, type SpaceWrite
} from './board-spaces-types.js';

export type PostArgs = { reader: SpaceReader; name: string; path: string; text: string; request: string; target?: string; as?: DisplayProfile };
export type ReplyArgs = { reader: SpaceReader; name: string; path: string; parent: string; text: string; request: string; as?: DisplayProfile };
export type PostMessageArgs = { reader: SpaceReader; name: string; request: string; command: SpacePost; as?: DisplayProfile };
export type ChannelArgs = { reader: SpaceReader; name: string; path: string; privateChannel: boolean; request: string };

type Posting = {
  core: SpaceCore;
  scope: Scoped;
  request: string;
  path: string;
  target?: string;
  body: string;
  parent?: MessageView;
  profile?: DisplayProfile;
};

export function composerProfiles(core: SpaceCore, reader: SpaceReader, name: string, path: string) {
  return useChannel(core, { reader, name, path, mode: 'read', rights: ['post'] }, async (scope) => {
    if (scope.who.role === 'reader' || core.archives.state(scope.space.id, path).archived) throw denied();
    const {actors} = await scope.api<{actors: Array<{id:string}>}>('/actors');
    const prefix = boardPrincipal(scope.who.actor) + '+';
    const own = actors.filter(a => a.id.startsWith(prefix)).map(a => a.id.slice(prefix.length))
      .filter(n => /^[a-z][a-z0-9-]{0,31}$/.test(n));
    return [...new Set([...own, 'claude', 'codex', 'grok'])];
  });
}

async function lookup(scope: Scoped, id: string): Promise<MessageView | undefined> {
  const found = await scope.authority.request(scope.who.actor, '/posts/' + id);
  if (found.status === 404) return undefined;
  if (!found.ok) throw new Error('The original post could not be checked.');
  const { message } = await found.json();
  if (!message) throw new Error('The original post could not be checked.');
  return message;
}

async function priorPost(post: Posting, saved: Prepared<PostRequest> | undefined, prepare: (recovery: Prepared<PostRequest>) => void) {
  const { scope } = post;
  const reread = async (id: string) => (id && (post.profile || post.parent) ? lookup(scope, id) : undefined);
  if (saved) return { id: saved[1], previous: await reread(saved[1]) };
  // Pre-rule versions used a predictable client ID and left the phase at 'new'.
  const legacy = await lookup(scope, 'dx-' + sha256Json([scope.space.id, scope.who.actor, post.request]));
  if (legacy && legacy.text !== post.body) throw new Error('The original post differs from this request.');
  if (legacy) return { id: undefined, previous: legacy };
  const id = 'dx-' + randomUUID();
  prepare(['post', id]);
  return { id, previous: await reread(id) };
}

async function rememberedProfile(scope: Scoped, profile: DisplayProfile, actorId: string) {
  if (profile.avatar !== undefined) return profile;
  const { actors } = await scope.api<{ actors: Array<{ id: string; avatar: string | null }> }>(
    '/actors?' + new URLSearchParams({ id: actorId })
  );
  const avatar = actors.find(a => a.id === actorId)?.avatar;
  return avatar?.startsWith('https://') ? displayProfile(profile.name, avatar) : profile;
}

async function sendPost(post: Posting, id: string | undefined, postingAs: DisplayProfile | undefined) {
  const { core, scope, path, target, body, parent } = post;
  if (target) core.pickedWrites.set(scope.authority, { path, actor: scope.who.actor, target });
  try {
    const result = await scope.api<{ message: MessageView; mentions?: Mentioned[] }>('/messages', {
      ...(parent ? { re: parent.id } : { channel: path }), text: body, noSync: true, id
    }, postingAs);
    return { message: result.message, unresolved: unresolvedTypedNames(body, result.mentions) };
  } finally {
    if (target) core.pickedWrites.delete(scope.authority);
  }
}

function checkPosted({ path, parent }: Posting, message: MessageView, by: { principal: string; actor: string }) {
  const thread = parent ? (parent.re ?? parent.id) : null;
  const replyMatches = !parent || (message.replyTo ?? message.re) === parent.id;
  // The persisted private ID identifies normalized posts on retry, even after a rule change.
  if (!message.noSync || message.re !== thread || !replyMatches || message.channel !== path || !matchesFields(message.by, by))
    {throw new Error('The original post differs from this request.');}
}

async function publish(post: Posting, saved: Prepared<PostRequest> | undefined, prepare: (recovery: Prepared<PostRequest>) => void) {
  const { scope, profile, parent } = post;
  const { id, previous } = await priorPost(post, saved, prepare);
  const principal = boardPrincipal(scope.who.actor);
  const actorId = profile ? principal + '+' + profile.name.toLowerCase() : principal;
  const sent = previous
    ? { message: previous, unresolved: [] }
    : await sendPost(post, id, profile ? await rememberedProfile(scope, profile, actorId) : profile);
  const { message, unresolved } = sent;
  checkPosted(post, message, { principal, actor: actorId });
  return {
    id: message.id,
    author: scope.who.actor,
    channel: post.path,
    ...(parent ? { thread: message.re, replyTo: parent.id } : {}),
    ...(profile ? { profile: message.by.profile } : {}),
    ...(unresolved.length ? { unresolved } : {})
  };
}

function checkCompose(target: string | undefined, text: string) {
  if (
    target !== undefined &&
    !mentionGroups.includes(target) &&
    !/^(discord:\d{15,20}|agent:[a-f0-9-]{36})$/.test(target)
  )
    {throw new Error('Choose a recipient from the channel picker.');}
  if (!text.trim() || text.length > 4000) throw new Error('Send 1–4000 characters.');
}

const addressed = (target: string | undefined, text: string) =>
  target ? (target.startsWith('@') ? target : '@[' + boardPrincipal(target) + ']') + ' ' + text : text;

export function postMessage(core: SpaceCore, { reader, name, request, command, as }: PostMessageArgs) {
  const [verb, path, value] = command;
  const target = verb === 'mention' ? value : undefined;
  const text = verb === 'post' ? value : command[3];
  const profile = as && displayProfile(as.name, as.avatar);
  checkCompose(target, text);
  return useChannel(core, { reader, name, path, mode: 'write', rights: ['post'] }, async (scope) => {
    const body = addressed(target, text);
    const parent = verb === 'reply' ? await exactMessage(scope.api, path, value) : undefined;
    const original: PostRequest = profile
      ? [...command, 'as', profile.name, JSON.stringify(profile.avatar ?? null), profile.avatar === undefined ? 'remember' : 'explicit']
      : command;
    const post: Posting = { core, scope, request, path, target, body, parent, profile };
    return mutation(core, scope, { request, args: original }, (saved, prepare) => publish(post, saved, prepare));
  });
}

type PrivateChannel = { scope: Scoped; path: string; saved: Prepared<SpaceWrite> | undefined; prepare: () => void };

async function openPrivateChannel({ scope, path, saved, prepare }: PrivateChannel) {
  const { api, who } = scope;
  const pattern = path + '/';
  const grants = (await nativeGrants(api)).filter((g) =>
    Object.keys(g.can).some((p) => p === path || p.startsWith(pattern))
  );
  if (!saved) {
    if (grants.length || (await occupied(api, path, true)))
      {throw new Error(
        'A channel or grant already occupies this path. Choose a fresh path for a private channel.'
      );}
    prepare();
  } else if (grants.length && !(grants.length === 2 && privateChannelGrants(grants, who.actor, pattern)))
    {throw new Error('The private channel grants changed before creation finished.');}
  if (!grants.length)
    {await api('/grants/batch', {
      grants: [
        { principals: [user(who.actor)], can: { [pattern]: 'all' } },
        { principals: [{ kind: 'everyone' }], can: { [pattern]: [] } }
      ]
    });}
}

export async function channel(core: SpaceCore, { reader, name, path, privateChannel, request }: ChannelArgs) {
  exact(path);
  return use(core, { reader, name, mode: 'write' }, async (scope) => {
    await channelAccess(scope.api, path, 'post');
    if (privateChannel && !scope.me.can['*']?.includes('manage')) throw denied();
    const change = ['channel', path, `${privateChannel}`] satisfies SpaceWrite;
    return mutation(core, scope, { request, args: change }, async (saved, prepare) => {
      core.archives.requireOpen(scope.space.id,path);
      if (privateChannel) await openPrivateChannel({ scope, path, saved, prepare: () => prepare(change) });
      await scope.api('/channels', { path });
      return { channel: path, private: privateChannel };
    });
  });
}
