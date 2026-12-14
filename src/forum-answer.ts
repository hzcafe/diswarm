import { Routes } from 'discord.js';
import { sha256Json } from './digest.js';
import { messageSchema, messageVersion, type ForumMessage, type Transport } from './forum-api.js';
import { controlText, references } from './forum-task.js';

type Answer = { post: string; guild: string; me: string; input: string; version?: string; body: { content: string } };

function validateInput(messages: ForumMessage[], request: Answer) {
  const input = messages.find(m => m.id === request.input);
  if (!input || input.webhook_id || input.author.id === request.me) throw Error('Choose an incoming message on this post.');
  if (request.version && messageVersion(input) !== request.version) throw Error('The input changed. Read it again.');
}

function received(messages: ForumMessage[], request: Answer) {
  const thread = { id: request.post, guild_id: request.guild };
  const replies = messages.filter(m => m.author.id === request.me && !m.webhook_id &&
    m.channel_id === request.post && references(m, thread, request.input) && !controlText(m.content));
  const [reply] = replies;
  if (reply && (replies.length > 1 || reply.content !== request.body.content))
    throw Error('This worker already answered that message. Read the discussion before posting a correction.');
  return reply;
}

export async function answer(rest: Transport, read: () => Promise<ForumMessage[]>, request: Answer) {
  const messages = await read();
  validateInput(messages, request);
  const existing = received(messages, request);
  if (existing) return existing;
  const { post, input, me } = request;
  const body = { ...request.body, nonce: sha256Json(['answer', post, input, me]).slice(0, 24), enforce_nonce: true,
    message_reference: { channel_id: post, message_id: input, fail_if_not_exists: true } };
  const sent = await rest.post(Routes.channelMessages(post), { body })
    .then(result => ({ result }), (error: unknown) => ({ error }));
  if ('error' in sent) {
    const retry = await read();
    validateInput(retry, request);
    const saved = received(retry, request);
    if (saved) return saved;
    throw sent.error;
  }
  const receipt = received([messageSchema.parse(sent.result)], request);
  if (!receipt) throw Error('Discord did not confirm the reply on the selected message.');
  return receipt;
}
