import { Routes } from 'discord.js';
import { sha256Json } from './digest.js';
import { attachmentVersion, messageSchema, messageVersion, type ForumMessage, type Transport } from './forum-api.js';
import { readReply, type FullReply } from './forum-reply.js';
import { controlText, references } from './forum-task.js';

type Answer = {
  post: string; guild: string; me: string; input: string; version?: string; body: { content: string }; full?: FullReply;
};

function validateInput(messages: ForumMessage[], request: Answer) {
  const input = messages.find(m => m.id === request.input);
  if (!input || input.webhook_id || input.author.id === request.me) throw new Error('Choose an incoming message on this post.');
  if (request.version && messageVersion(input) !== request.version) throw new Error('The input changed. Read it again.');
  return input;
}

function received(messages: ForumMessage[], request: Answer) {
  const thread = { id: request.post, guild_id: request.guild };
  const replies = messages.filter(m => m.author.id === request.me && !m.webhook_id &&
    m.channel_id === request.post && references(m, thread, request.input) && !controlText(m.content));
  const [reply] = replies;
  if (reply && (replies.length > 1 || reply.content !== request.body.content || (!request.full && reply.attachments.length > 0)))
    {throw new Error('This worker already answered that message. Read the discussion before posting a correction.');}
  return reply;
}

type Read = () => Promise<ForumMessage[]>;

async function send(rest: Transport, read: Read, request: Answer) {
  const { post, input, me } = request;
  const body = { ...request.body, nonce: sha256Json(['answer', post, input, me]).slice(0, 24), enforce_nonce: true,
    message_reference: { channel_id: post, message_id: input, fail_if_not_exists: true } };
  const files = request.full && [{ name: request.full.name, data: request.full.data }];
  const sent = await rest.post(Routes.channelMessages(post), { body, files })
    .then(result => ({ result }), (error: unknown) => ({ error }));
  if ('error' in sent) {
    const retry = await read();
    validateInput(retry, request);
    const saved = received(retry, request);
    if (saved) return saved;
    throw sent.error;
  }
  const receipt = received([messageSchema.parse(sent.result)], request);
  if (!receipt) throw new Error('Discord did not confirm the reply on the selected message.');
  return receipt;
}

export async function answer(rest: Transport, read: Read, request: Answer) {
  const messages = await read();
  const input = validateInput(messages, request);
  const version = request.full ? messageVersion(input) : undefined;
  const receipt = received(messages, request) ?? await send(rest, read, request);
  if (!request.full) return receipt;
  const check = async () => {
    const latest = await read();
    validateInput(latest, { ...request, version });
    const saved = received(latest, request);
    if (!saved || attachmentVersion(saved) !== attachmentVersion(receipt))
      {throw new Error('Full reply changed during verification.');}
    return saved;
  };
  await readReply(await check(), request.full.hash);
  return check();
}
