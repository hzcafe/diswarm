import type { Client, ForumChannel, Message, ThreadChannel } from 'discord.js';
import type { Config } from './config.js';
import type { Store } from './store.js';
import type { Bridge } from './bridge.js';
import type { BoardService } from './board-service.js';
import type { Swarm } from './swarm.js';
import type { BoardInbox } from './board-inbox.js';
import type { TopicPickup } from './topic-pickup.js';
import type { InboundMediaCache } from './inbound-cache.js';
import type { DiscordApprovalReviews } from './discord-approval-review.js';
import type { Delivery, DeliveryReceipt, SendOptions, SentMessage } from './types.js';

/** The Discord adapter's shared state, read by the modules that act for it. */
export interface DiscordHost {
  readonly client: Client;
  readonly config: Config;
  readonly store: Store;
  board?: BoardService;
  bridge?: Bridge;
  swarm?: Swarm;
  boardInbox?: BoardInbox;
  pickup?: TopicPickup;
  sessionForum?: ForumChannel;
  closed: boolean;
  readonly media: InboundMediaCache;
  readonly approvalReviews: DiscordApprovalReviews;
  /** Messages held back per channel while that channel's history is recovered. */
  readonly buffered: Map<string, Message[]>;
  readonly incoming: Map<string, Promise<void>>;
  readonly threadInputs: Map<string, Promise<void>>;
  readonly unconfirmedSteerEdits: Map<string, Promise<unknown>>;
  channel(id: string, activate?: boolean, force?: boolean, parentId?: string): Promise<ThreadChannel>;
  deliveryChannel(id: string, delivery: Delivery): Promise<ThreadChannel>;
  runInput(id: string, threadId: string, work: () => Promise<unknown>): Promise<void>;
  receive(msg: Message): Promise<void>;
  send(channelId: string, delivery: Delivery, nonce: string, options?: SendOptions): Promise<string | SentMessage>;
  edit(channelId: string, id: string, delivery: Delivery): Promise<DeliveryReceipt>;
  deliverNativeCards(): Promise<void>;
}

export function connectedBridge(host: Pick<DiscordHost, 'bridge'>): Bridge {
  if (!host.bridge) throw new Error('Discord is not connected to the bridge.');
  return host.bridge;
}

export function activeBridge(host: Pick<DiscordHost, 'bridge' | 'closed'>): Bridge {
  if (host.closed) throw new Error('Diswarm is shutting down. Try this action again after it reconnects.');
  return connectedBridge(host);
}
