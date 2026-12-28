import { sessionStarter } from './session-post.js';
import type { TopicPickup } from './topic-pickup.js';
import { Client, GatewayIntentBits, Partials, ThreadAutoArchiveDuration, type ForumChannel, type Interaction, type Message,
  type ThreadChannel } from 'discord.js';
import { basename } from 'node:path';
import type { Config } from './config.js';
import type { Bridge } from './bridge.js';
import type { BoardService } from './board-service.js';
import type { BoardInbox } from './board-inbox.js';
import type { Swarm } from './swarm.js';
import { compact } from './render.js';
import { DiscordApprovalReviews } from './discord-approval-review.js';
import { discordPayload } from './components.js';
import type { Store } from './store.js';
import { InboundMediaCache } from './inbound-cache.js';
import { MissingThreadError } from './chat.js';
import type { SendOptions, SentMessage, ChatPort, Delivery, DeliveryReceipt, ThreadDescriptor } from './types.js';
import type { DiscordHost } from './discord-adapter-host.js';
import { connectBoard, listenForInput, login } from './discord-adapter-connect.js';
import { readStarter, receiveMessage } from './discord-adapter-inbox.js';
import { runThreadInput } from './discord-adapter-input.js';
import { hasUserInputAfter, recoverInbox } from './discord-adapter-recovery.js';
import { interactionRoutes, routeInteraction, type Routes } from './discord-adapter-interact.js';
import { flushNativeCards } from './discord-adapter-native-cards.js';
import { deliveryChannel, findThread } from './discord-adapter-delivery.js';
import { editDelivery, sendMessage } from './discord-adapter-send.js';

export class DiscordAdapter implements ChatPort, DiscordHost {
  readonly approvalReviews = new DiscordApprovalReviews();
  swarm?: Swarm;
  readonly client:Client;
  sessionForum?: ForumChannel;
  pickup?: TopicPickup;
  bridge?: Bridge;
  boardInbox?: BoardInbox;
  closed = false;
  readonly buffered = new Map<string, Message[]>();
  readonly incoming = new Map<string, Promise<void>>();
  readonly threadInputs = new Map<string, Promise<void>>();
  readonly unconfirmedSteerEdits = new Map<string, Promise<unknown>>();
  private nativeCards?: Promise<void>;
  private inboxTimer?: ReturnType<typeof setInterval>;
  private recovery?: Promise<void>;
  private quiet?: Promise<void>;
  private mediaCache?: InboundMediaCache;
  private readonly routes: Routes;
  get media(): InboundMediaCache { return this.mediaCache ??= new InboundMediaCache(this.store, this.config.stateDir, this.config.inbound); }
  constructor(readonly config: Config, readonly store: Store, public board?: BoardService) {
    const intents=[GatewayIntentBits.Guilds,GatewayIntentBits.GuildMessages,GatewayIntentBits.MessageContent];
    if (config.boardForumId) intents.push(GatewayIntentBits.GuildMessageReactions);
    this.client=new Client({intents,partials:[Partials.Message],allowedMentions:{parse:[],repliedUser:false}});
    this.routes = interactionRoutes(this);
  }
  boardMessageDelivered(channel:string,message:string) {
    void this.boardInbox?.projected(channel,message).catch(error=>console.error('Board reaction recovery:',error));
  }

  async login(token: string): Promise<void> {
    this.sessionForum = await login(this, token);
  }
  private startBoard(bridge: Bridge, forum: string): void {
    try { connectBoard(this, bridge, forum); }
    catch (error) {
      console.error('Task board startup:', error);
      void this.pickup?.stop();
      this.pickup = undefined;
      void this.board?.close().catch((failure: unknown) => console.error('Task board shutdown:', failure));
      this.board = undefined;
    }
  }
  connect(bridge: Bridge): void {
    this.bridge = bridge;
    if (this.config.boardForumId) this.startBoard(bridge, this.config.boardForumId);
    listenForInput(this, bridge, interaction => this.interact(interaction));
    void this.catchUp();
    this.inboxTimer = setInterval(() => {
      void this.catchUp();
      void this.deliverNativeCards().catch(error => console.error('Native task card:', error));
      void this.boardInbox?.checkHandoff().catch(error => console.error('Board writer recovery:', error));
    }, 30_000);
  }
  catchUp(): Promise<void> {
    if (this.recovery) return this.recovery;
    if (this.closed || !this.bridge) return Promise.resolve();
    this.recovery = recoverInbox(this).catch((error: unknown) => console.error(`Discord history recovery: ${String(error)}`)).finally(() => { this.recovery = undefined; });
    return this.recovery;
  }
  hasUserInputAfter(channelId: string, cursor: string, owner: string): Promise<boolean> {
    return hasUserInputAfter(this, { channelId, cursor, owner });
  }
  readStarter(post: string) { return readStarter(this, post); }
  receive(msg: Message): Promise<void> { return receiveMessage(this, msg); }
  runInput(id: string, threadId: string, work: () => Promise<unknown>): Promise<void> {
    return runThreadInput(this, id, threadId, work);
  }
  private interact(interaction: Interaction): Promise<void> { return routeInteraction(this, interaction, this.routes); }
  deliverNativeCards(): Promise<void> {
    return this.nativeCards ??= flushNativeCards(this).finally(() => { this.nativeCards = undefined; });
  }
  async createThread(thread: ThreadDescriptor, replacingChannelId?: string): Promise<string> {
    if (!this.sessionForum) throw new Error('Discord is not ready.');
    return this.createSessionPost(this.sessionForum, thread, replacingChannelId);
  }
  /** A session's forum post. A forum thread takes no nonce, so the post ID is saved and reused before any retry creates another. */
  private async createSessionPost(forum: ForumChannel, thread: ThreadDescriptor, replacingChannelId?: string): Promise<string> {
    const key = `session-post:${thread.id}${replacingChannelId ? `:replacement:${replacingChannelId}` : ''}`;
    const saved = this.store.getMeta(key);
    if (saved) {
      try { await this.checkThread(saved); return saved; }
      catch (error) { if (!(error instanceof MissingThreadError) || error.channelId !== saved) throw error; }
    }
    const nativeId = thread.id.slice(thread.id.lastIndexOf('/') + 1);
    const post = await forum.threads.create({
      name: compact(`${thread.name || basename(thread.cwd)} · ${nativeId.slice(0, 8)}`, 100), autoArchiveDuration: ThreadAutoArchiveDuration.OneDay,
      message: discordPayload(sessionStarter(thread), [], [], this.config.artifacts),
    });
    this.store.setMeta(key, post.id);
    return post.id;
  }
  async checkThread(channelId: string): Promise<void> { await this.channel(channelId, false, true); }
  /** A linked session lives in a post of `sessionForumId`; other parents are named explicitly. */
  channel(id: string, activate = true, force = false, parentId?: string): Promise<ThreadChannel> {
    return findThread(this, { id, activate, force, parentId });
  }
  deliveryChannel(id: string, delivery: Delivery): Promise<ThreadChannel> { return deliveryChannel(this, id, delivery); }
  send(channelId: string, delivery: Delivery, nonce: string, options: SendOptions = {}): Promise<string | SentMessage> {
    return sendMessage(this, channelId, delivery, { nonce, ...options });
  }
  edit(channelId: string, id: string, delivery: Delivery): Promise<DeliveryReceipt> { return editDelivery(this, channelId, id, delivery); }
  /** Stop taking input and finish what is in flight. Discord stays connected, so the bridge can still post what its sessions say on stopping. */
  quiesce(): Promise<void> {
    return this.quiet ??= (async () => {
      this.approvalReviews.close();
      this.closed = true; clearInterval(this.inboxTimer);
      await this.pickup?.stop();
      await this.boardInbox?.close();
      await this.recovery;
      await Promise.allSettled(this.incoming.values());
      await this.swarm?.close();
      await this.board?.close();
    })();
  }
  async close(): Promise<void> {
    try { await this.quiesce(); } finally { await this.client.destroy(); }
  }
}
