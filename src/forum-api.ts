import { ApplicationFlags, ChannelType, ComponentType, Routes, type REST } from 'discord.js';
import { z } from 'zod';
import { chatTagIds } from './session-post.js';
import { sha256Json } from './digest.js';
import { compareIds, discordId, fileLimit } from './forum-task.js';

export const scanConcurrency = 16;
export type Transport = Pick<REST, 'get' | 'post'>;
export function observedTransport(rest:Transport, write:()=>void, readFailed:(error:unknown)=>never):Transport {
  return {
    async get(...args) {
      try { return await rest.get(...args); }
      catch (error) { return readFailed(error); }
    },
    post(...args) { write(); return rest.post(...args); }
  };
}

const user = z.object({ id: z.string(), username: z.string().optional(), bot: z.boolean().optional() });
const forumChannel = z.object({ id: z.string(), type: z.enum(ChannelType), guild_id: z.string() });
const app = z.object({ id: z.string(), bot: user.optional(), flags: z.number().default(0) });
const boardForum = forumChannel.extend({ available_tags: z.array(z.object({ id: z.string(), name: z.string() })).optional() });
const threadSchema = forumChannel.extend({
  name: z.string(), parent_id: z.string().nullable(), owner_id: z.string(),
  last_message_id: z.string().nullish(), applied_tags: z.array(z.string()).optional(),
  thread_metadata: z.object({ archived: z.boolean(), locked: z.boolean().optional(), archive_timestamp: z.string() }).optional()
});
export type ForumThread = z.infer<typeof threadSchema>;
const threads = z.object({ threads: z.array(threadSchema), has_more: z.boolean().optional() });
const attachment = z.object({
  id: z.string(), filename: z.string(), size: z.number(), url: z.string(), content_type: z.string().nullish()
});
const container = z.object({ type: z.literal(ComponentType.Container), components: z.array(z.unknown()) });
const fileComponent = z.object({
  type: z.literal(ComponentType.File), name: z.string(), size: z.number().int().nonnegative(),
  file: z.object({ attachment_id: z.string().regex(/^[1-9]\d{16,19}$/), content_type: z.string().nullish(),
    url: z.string().optional(), proxy_url: z.string().optional() })
});

function componentType(part: unknown) {
  return part && typeof part === 'object' && 'type' in part ? part.type : undefined;
}

function children(part: unknown) {
  if (componentType(part) !== ComponentType.Container) return [part];
  return container.safeParse(part).data?.components ?? [];
}

// Components V2 can carry the only copy of a file receipt. Most cards contain just text.
function includeFiles<T extends { components: unknown[]; attachments: Array<z.infer<typeof attachment>> }>(message: T) {
  for (const part of message.components) {
    for (const child of children(part)) {
      if (componentType(child) !== ComponentType.File) continue;
      const entry = fileComponent.safeParse(child).data;
      if (!entry || message.attachments.some(a => a.id === entry.file.attachment_id)) continue;
      const url = entry.file.url ?? entry.file.proxy_url;
      if (url) {message.attachments.push({ id: entry.file.attachment_id, filename: entry.name,
        size: entry.size, url, content_type: entry.file.content_type });}
    }
  }
  return message;
}

export const messageSchema = z.object({
  id: z.string(), channel_id: z.string(), author: user, content: z.string(),
  timestamp: z.string().optional(), edited_timestamp: z.string().nullish(), webhook_id: z.string().optional(),
  message_reference: z.object({ message_id: z.string().optional(), channel_id: z.string().optional(),
    guild_id: z.string().optional(), type: z.number().optional() }).optional(),
  mentions: z.array(user).default([]), embeds: z.array(z.unknown()).default([]), components: z.array(z.unknown()).default([]),
  attachments: z.array(attachment)
}).transform(includeFiles);
export type ForumMessage = z.infer<typeof messageSchema>;
// Discord rotates the signature on a downloadable file even when the message is unchanged.
function mediaKey(key: string, value: unknown) {
  if (typeof value === 'string' && (key === 'url' || key === 'proxy_url') &&
      /^https:\/\/(cdn\.discordapp\.com|media\.discordapp\.net)\/attachments\//.test(value))
    {return value.split('?', 1)[0];}
  return value;
}

export function messageVersion(m: ForumMessage) {
  return sha256Json([m.channel_id, m.id, m.author.id, m.content, m.edited_timestamp, m.message_reference?.message_id,
    m.attachments.map(a => [a.id, a.filename, a.size, a.content_type]),
    JSON.stringify([m.components, m.embeds], mediaKey)]);
}

export function attachmentVersion(message: ForumMessage) {
  const version = messageVersion(message);
  if (!message.attachments.length) return version;
  const paths = message.attachments.map(file => file.url.split('?', 1)[0]);
  return sha256Json([version, paths]);
}

const messagePage = z.array(messageSchema);
export const postReceipt = z.object({ id: z.string() });

export async function previousMessages(rest: Transport, post: string, before?: string) {
  const query = new URLSearchParams({ limit: '100' });
  if (before) query.set('before', before);
  const page = messagePage.parse(await rest.get(Routes.channelMessages(post), { query }));
  if (page.some(m => m.channel_id !== post || (before && compareIds(m.id, before) >= 0)))
    {throw new Error('Discord returned an inconsistent message page.');}
  return page.toSorted((a, b) => compareIds(b.id, a.id));
}

export function messageBody(content: string) {
  if (!content.trim() || content.length > 2000) throw new Error('Use 1–2000 characters per Discord message.');
  return { content, allowed_mentions: { parse: [], replied_user: false } };
}

export async function connectForum(rest: Transport, id: string) {
  const [channel, identity, application] = await Promise.all([
    rest.get(Routes.channel(discordId(id))), rest.get(Routes.user('@me')), rest.get(Routes.currentApplication())
  ]);
  const forum = boardForum.parse(channel); const me = user.parse(identity); const client = app.parse(application);
  if (forum.id !== id || forum.type !== ChannelType.GuildForum) throw new Error('Select a Discord forum.');
  if (!me.bot || (client.bot?.id ?? client.id) !== me.id) throw new Error('Use a Discord bot token.');
  if (!(client.flags & (ApplicationFlags.GatewayMessageContent | ApplicationFlags.GatewayMessageContentLimited)))
    {throw new Error('Enable Message Content Intent for the worker bot to read the full discussion.');}
  return { guild: forum.guild_id, forum: id, me: me.id, chatTags: chatTagIds(forum.available_tags) };
}

export async function getPost(rest: Transport, id: string) {
  const reply = await rest.get(Routes.channel(discordId(id)));
  return threadSchema.safeParse(reply).data;
}

export async function getMessage(rest: Transport, post: string, id: string) {
  const route = Routes.channelMessage(discordId(post), discordId(id));
  const message = messageSchema.parse(await rest.get(route));
  if (message.channel_id !== post || message.id !== id) throw new Error('Discord returned a different message.');
  return message;
}

export async function* forumThreads(rest: Transport, site: { guild: string; forum: string }, archived: boolean) {
  const active = threads.parse(await rest.get(Routes.guildActiveThreads(site.guild)));
  yield* active.threads;
  if (!archived) return;
  let before: string | undefined;
  for (;;) {
    const query = new URLSearchParams({ limit: '100' });
    if (before) query.set('before', before);
    const page = threads.parse(await rest.get(Routes.channelThreads(site.forum, 'public'), { query }));
    yield* page.threads;
    if (!page.has_more) return;
    const last = page.threads.at(-1)?.thread_metadata?.archive_timestamp;
    if (!last || last === before) throw new Error('Discord returned an incomplete archive page.');
    before = last;
  }
}


export async function attachmentBytes(file: ForumMessage['attachments'][number], channel: string, limit = fileLimit) {
  const { downloadBoardAttachment, discordMediaURL } = await import('./inbound-media.js');
  const url = discordMediaURL(file.url);
  if (!url || !new URL(url).pathname.startsWith('/attachments/' + channel + '/' + discordId(file.id) + '/') ||
      !Number.isSafeInteger(file.size) || file.size < 0 || file.size > limit)
    {throw new Error('Attachment outside the download policy.');}
  const data = await downloadBoardAttachment({
    name: file.filename, url: file.url, size: file.size, contentType: file.content_type ?? null
  }, file.size);
  if (data.length !== file.size) throw new Error('Incomplete Discord download.');
  return data;
}
