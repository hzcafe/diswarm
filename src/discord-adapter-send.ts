import type { DMChannel, Message, ThreadChannel } from 'discord.js';
import { discordBotId } from './discord-directory.js';
import { attachmentReceiptKey } from './board-publication.js';
import { InboxDMUnavailable } from './board-notices.js';
import { card, compact, replyReceipts } from './render.js';
import { asDiscordEdit, discordEditPayload, prepareDiscordPayload, renderedFooter } from './components.js';
import { artifactUploads } from './artifacts.js';
import { discordNotFound, InactiveBoardPost, MissingMessageError, MissingThreadError, temporaryDiscordFailure, uploadRejected } from './chat.js';
import type { Store } from './store.js';
import type { Delivery, DeliveryReceipt, SendOptions, SentMessage, UploadedFile } from './types.js';
import type { DiscordHost } from './discord-adapter-host.js';
import { fileReceipt, hasReceiptFooter, messageFiles, requiresDeliveryCheck, turnControlCard, withoutFiles,
  type DiscordPayload, type MessageWrite, type ReceiptFooter, type Written } from './discord-adapter-messages.js';
import { inspectPublicationEdit } from './discord-adapter-publication.js';

type Post = { channel: ThreadChannel; channelId: string };
type ReceiptSearch = { footer: ReceiptFooter; boundary: string; replyTo?: string };

export function prepareMessage(host: Pick<DiscordHost, 'store' | 'config'>, delivery: Delivery, retained: UploadedFile[] = []) {
  const uploads = artifactUploads(host.store, delivery, retained);
  return prepareDiscordPayload(uploads.delivery, uploads.files, retained, host.config.artifacts);
}

function replyReference(delivery: Delivery) {
  if (delivery.boardTask?.replyTo) return { messageReference: delivery.boardTask.replyTo, failIfNotExists: true };
  return delivery.replyTo ? { messageReference: delivery.replyTo, failIfNotExists: false } : undefined;
}

async function writeMessage(host: DiscordHost, { channel, channelId }: Post, target: MessageWrite, prepared: DiscordPayload): Promise<Written> {
  let plan = prepared;
  const delivery = plan.source;
  const write = () => {
    if (target.kind === 'edit') return channel.messages.edit(target.id, asDiscordEdit(plan));
    return channel.send({ ...plan.payload, reply: replyReference(delivery), nonce: target.nonce, enforceNonce: true });
  };
  let message: Message; let retryAttachments = false;
  try { message = await write(); }
  catch (error) {
    retryAttachments = temporaryDiscordFailure(error);
    if ((!uploadRejected(error) && !retryAttachments) || !plan.payload.files.length) throw error;
    console.error(`Discord file upload rejected: ${compact(String(error), 1000)}`);
    plan = prepareDiscordPayload(withoutFiles(delivery, retryAttachments), [], [], host.config.artifacts);
    if (requiresDeliveryCheck(delivery, target.kind)) await host.deliveryChannel(channelId, delivery);
    message = await write();
  }
  return { message, plan, approvalReview: plan.approvalReview, retryAttachments };
}

function pageMatch(page: Iterable<Message>, author: string, { footer, boundary, replyTo }: ReceiptSearch) {
  let oldest: string | undefined;
  for (const msg of page) {
    if (!oldest || BigInt(msg.id) < BigInt(oldest)) oldest = msg.id;
    if (BigInt(msg.id) <= BigInt(boundary) || msg.author.id !== author || msg.reference?.messageId !== replyTo) continue;
    if (hasReceiptFooter(msg, footer)) return { found: msg.id, oldest };
  }
  return { oldest };
}

/** The ID of a message this bot already sent after `boundary` with the receipt footer, if any. */
export async function recoverReceipt(host: Pick<DiscordHost, 'client'>, channel: ThreadChannel | DMChannel, search: ReceiptSearch): Promise<string | undefined> {
  const author = await discordBotId(host.client);
  const boundary = BigInt(search.boundary);
  let before: string | undefined;
  for (;;) {
    const page = await channel.messages.fetch({ before,limit:100,cache:false });
    const { found, oldest } = pageMatch(page.values(), author, search);
    if (found) return found;
    if (page.size < 100 || !oldest || BigInt(oldest) <= boundary) return undefined;
    if (before && BigInt(oldest) >= BigInt(before)) throw new Error('Could not advance the decision receipt lookup.');
    before = oldest;
  }
}

function receiptMarker(delivery: Delivery) {
  return delivery.swarmRun?.id ?? replyReceipts.map(([source]) => delivery.boardTask?.[source]?.marker).find(value => value != null);
}

/** Finds an earlier copy of an unconfirmed send. Undefined means a new message is still needed. */
async function earlierCopy(host: DiscordHost, { channel, channelId }: Post, delivery: Delivery, revised?: boolean): Promise<string | SentMessage | undefined> {
  const marker = receiptMarker(delivery);
  if (!marker) return undefined;
  const boundary = host.board?.inThread(channelId)?.recordAfter;
  if (!boundary) throw new InactiveBoardPost('The original receipt post is unavailable');
  const footer = delivery.swarmRun ? { exact: renderedFooter(marker) } : { marker };
  const existing = await recoverReceipt(host, channel, { footer, boundary, replyTo: delivery.boardTask?.replyTo });
  if (!existing) {
    await host.deliveryChannel(channelId, delivery);
    return undefined;
  }
  if (requiresDeliveryCheck(delivery, 'send')) await host.deliveryChannel(channelId, delivery);
  return reusedCopy(host.store, { channelId, existing, delivery, revised });
}

function reusedCopy(store: Store, { channelId, existing, delivery, revised }: { channelId: string; existing: string; delivery: Delivery; revised?: boolean }): string | SentMessage {
  if (!delivery.artifacts?.length && !delivery.file && !revised) return existing;
  if(!delivery.boardTask?.managedReply) store.setMeta(`attachments:${channelId}:${existing}`, '[]');
  return { id:existing,needsEdit:true };
}

async function sendNew(host: DiscordHost, post: Post, delivery: Delivery, { nonce, revisedWithoutReceipt }: SendRequest) {
  const sent = await writeMessage(host, post, { kind: 'send', nonce }, prepareMessage(host, delivery));
  const id = sent.message.id;
  // Discord can return an older revision for this nonce, even with identical
  // filenames. Only a successful edit establishes which bytes it now holds.
  if (revisedWithoutReceipt) {
    host.store.setMeta(`attachments:${post.channelId}:${id}`, '[]');
    return { id, needsEdit: true as const };
  }
  // An enforced nonce may return a previous send with different attachments.
  // Record that message's ID so the outbox can reconcile by editing it.
  const receipt = fileReceipt(host.store, post.channelId, sent);
  return receipt.approvalReview || receipt.retryAttachments ? { id, ...receipt } : id;
}

type SendRequest = SendOptions & { nonce: string };

export async function sendMessage(host: DiscordHost, channelId: string, delivery: Delivery, request: SendRequest): Promise<string | SentMessage> {
  try {
    const post = { channel: await host.deliveryChannel(channelId,delivery), channelId };
    const existing = request.unconfirmedSend ? await earlierCopy(host, post, delivery, request.revisedWithoutReceipt) : undefined;
    return existing ?? await sendNew(host, post, delivery, request);
  } catch (error) {
    if (delivery.boardTask?.replyTo && discordNotFound(error, 10008)) throw new InactiveBoardPost('The selected reply target is unavailable');
    if (discordNotFound(error, 10003)) throw new MissingThreadError(channelId);
    throw error;
  }
}

function retainedFiles(store: Store, channelId: string, id: string, delivery: Delivery): UploadedFile[] {
  const previous = delivery.boardTask?.contributor?.correction;
  return JSON.parse(
    store.getMeta(attachmentReceiptKey(channelId, id, delivery)) ??
      JSON.stringify(previous?.previousFiles ?? [])
  );
}

function verifiesCopy(delivery: Delivery) {
  const task = delivery.boardTask;
  return Boolean(task?.audit || task?.contributor?.correction || task?.publication || task?.managedReply);
}

async function checkRunCopy(host: DiscordHost, current: Message, id: string, run: NonNullable<Delivery['swarmRun']>) {
  const author = await discordBotId(host.client);
  if (current.id !== id || current.author.id !== author || !hasReceiptFooter(current, { exact: renderedFooter(run.id) }))
    {throw new InactiveBoardPost('The Discord message no longer identifies this run.');}
}

async function editMessage(host: DiscordHost, { channel, channelId }: Post, id: string, delivery: Delivery): Promise<DeliveryReceipt> {
  let retained = retainedFiles(host.store, channelId, id, delivery);
  const verifyCopy = verifiesCopy(delivery);
  const current = retained.length || verifyCopy || delivery.swarmRun ? await channel.messages.fetch({ message: id, force: true }) : undefined;
  if (current) {
    const available = messageFiles(current);
    retained = retained.filter(r => available.some(a => a.id === r.id && a.name === r.name));
  }
  if (delivery.swarmRun && current) {
    await checkRunCopy(host, current, id, delivery.swarmRun);
    await host.deliveryChannel(channelId,delivery);
  }
  const plan = prepareMessage(host, delivery, retained);
  if (verifyCopy && current) {
    const settled=await inspectPublicationEdit(host, current, plan);
    await host.deliveryChannel(channelId,delivery);
    if (settled) return settled;
  }
  const edited = await writeMessage(host, { channel, channelId }, { kind: 'edit', id }, plan);
  return fileReceipt(host.store, channelId, edited);
}

export async function editDelivery(host: DiscordHost, channelId: string, id: string, delivery: Delivery): Promise<DeliveryReceipt> {
  try {
    const channel = await host.deliveryChannel(channelId,delivery);
    if (!delivery.interactionReceipt) return await editMessage(host, { channel, channelId }, id, delivery);
    await host.unconfirmedSteerEdits.get(id)?.catch(() => {});
    await channel.messages.edit(id, discordEditPayload(turnControlCard(delivery.content, 'success')));
    return {};
  } catch (error) {
    if (discordNotFound(error, 10003)) throw new MissingThreadError(channelId);
    if (discordNotFound(error, 10008)) throw new MissingMessageError(channelId, id);
    throw error;
  }
}

const discordCode = (error: unknown) => typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;

type InboxNotice = { owner: string; forum: string; marker: string; retry: boolean; allowed: () => Promise<boolean> };

export async function inboxNotice(host: Pick<DiscordHost, 'client' | 'config'>, { owner, forum, marker, retry, allowed }: InboxNotice) {
  try {
    const channel = await host.client.users.createDM(owner);
    if (channel.recipientId !== owner) throw new Error('The private notification recipient could not be verified.');
    const existing = retry ? await recoverReceipt(host, channel, { footer: { marker }, boundary: channel.id }) : undefined;
    if (existing) return existing;
    if (!await allowed()) return null;
    const delivery = card('Open [the task forum](https://discord.com/channels/'+host.config.guildId+'/'+forum+') and use `/diswarm board inbox` to see your unread questions.',
      { title:'Board Inbox',footer:'Inbox notice · '+marker });
    const receipt = await channel.send({ ...prepareDiscordPayload(delivery).payload,nonce:marker,enforceNonce:true });
    return receipt.id;
  } catch (error) {
    if (discordCode(error) === 50007) throw new InboxDMUnavailable('Discord declined the private notification');
    throw error;
  }
}
