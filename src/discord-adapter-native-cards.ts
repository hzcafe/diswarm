import { deliveryNonce } from './render.js';
import { renderedFooter } from './components.js';
import type { BoardService } from './board-service.js';
import type { Task } from './board.js';
import { sentMessage, type Delivery } from './types.js';
import type { DiscordHost } from './discord-adapter-host.js';
import { recoverReceipt } from './discord-adapter-send.js';

type Cards = { host: DiscordHost; board: BoardService };

function taskPost(task: Task): string {
  if (!task.channel) throw new Error('The native task card has no task post.');
  return task.channel;
}

const taskCard = (board: BoardService, task: Task) => board.taskCard(task, true, board.operations().draining);

async function editCard({ host, board }: Cards, task: Task, message: string, payload: Delivery = taskCard(board, task)) {
  const receipt = await host.edit(taskPost(task), message, payload);
  if (receipt.retryAttachments) throw new Error('The native task card has pending attachments.');
}

/** A retried card first looks for a copy an earlier attempt sent, so the post keeps one card. */
async function recoveredCard(cards: Cards, task: Task, payload: Delivery) {
  const { host, board } = cards;
  const post = taskPost(task);
  const channel = await host.deliveryChannel(post, payload);
  const boundary = task.recordAfter;
  if (boundary === undefined) throw new Error('The native task card has no recorded post boundary.');
  const existing = await recoverReceipt(host, channel, { footer: { exact: renderedFooter(task.id, payload.card?.tone) }, boundary });
  if (!(await board.postAccess(task.owner.slice(8), post, 'write')))
    {throw new Error('The task post is unavailable to its creator.');}
  if (existing) await editCard(cards, task, existing, payload);
  return existing;
}

async function publishCard(cards: Cards, task: Task, retry: boolean) {
  const payload = taskCard(cards.board, task);
  const existing = retry ? await recoveredCard(cards, task, payload) : undefined;
  if (existing) return existing;
  const sent = sentMessage(await cards.host.send(taskPost(task), payload, deliveryNonce('native-task:' + task.id)));
  if (sent.needsEdit || sent.retryAttachments) throw new Error('The new task card needs another edit.');
  return sent.id;
}

function replyMarker(payload: Delivery): string {
  const marker = payload.boardTask?.managedReply?.marker;
  if (!marker) throw new Error('The native reply has no receipt marker.');
  return marker;
}

type Reply = { channel: string; payload: Delivery; retry: boolean; existing?: string | null };

async function publishReply(host: DiscordHost, { channel, payload, retry, existing }: Reply) {
  let target = existing;
  if (!target) {
    const nonce = deliveryNonce('native-reply:' + replyMarker(payload));
    const sent = sentMessage(await host.send(channel, payload, nonce, { unconfirmedSend: retry }));
    if (!sent.needsEdit) return { id: sent.id, complete: !sent.retryAttachments };
    target = sent.id;
  }
  const receipt = await host.edit(channel, target, payload);
  return { id: target, complete: !receipt.retryAttachments };
}

export async function flushNativeCards(host: DiscordHost) {
  const board = host.board;
  if (!board) return;
  const cards = { host, board };
  for (let count = 0; !host.closed && count < 25; count++) {
    const edited = await board.deliverNativeCards(
      (task, message) => editCard(cards, task, message),
      (task, retry) => publishCard(cards, task, retry),
      (channel, payload, retry, existing) => publishReply(host, { channel, payload, retry, existing }));
    if (!edited) break;
  }
}
