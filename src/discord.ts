import { shareInFlight } from './keyed-queue.js';
import { hasTable } from './sqlite-columns.js';
import { diswarmCommand, type BoardSlashRoute } from './discord-commands.js';
import { threadIn, buttonPanel, commandPanel, componentForm, deferPanel, formPanel, inBoardForum, menuPanel, panelRoutes } from './discord-board-interaction.js';
import { sha256Hex } from './digest.js';
import { interactProfile } from './discord-profiles.js';
import { interactEnrollment } from './discord-enrollment.js';
import { interactGuests } from './discord-guests.js';
import { interactMemberAccess } from './discord-member-access.js';
import { interactAgentAccess, autocompleteAgentAccess } from './discord-agent-access.js';
import { discordBotId, discordDirectoryNames } from './discord-directory.js';
import { autocompleteSpaceRecipient } from './discord-mention-picker.js';
import { interactRun, autocompleteRun } from './discord-runs.js';
import { discordPlanPublisher } from './discord-plan-post.js';
import { attachmentReceiptKey } from './board-publication.js';
import { historyPartition } from './board-managed-history.js';
import { interactTaskReply } from './discord-task-reply.js';
import { interactCorrection } from './discord-reply-corrections.js';
import { isDeepStrictEqual } from 'node:util';
import { currentPublication } from './board-publication.js';
import { ApplicationCommandType, ChannelType, Client, ComponentType,
  Events, GatewayDispatchEvents, GatewayIntentBits, MessageFlags, Partials, PermissionFlagsBits, type DMChannel,
  TextInputStyle, type APIMessageComponent, type APIUnfurledMediaItem,
  type ButtonInteraction, type ChatInputCommandInteraction, type Interaction, type Message, type ModalSubmitInteraction, ThreadAutoArchiveDuration, type ForumChannel, type TextChannel, type ThreadChannel } from 'discord.js';
import { basename } from 'node:path';
import { hostname } from 'node:os';
import { defaultArtifacts, type Config } from './config.js';
import type { Bridge } from './bridge.js';
import { InboxDMUnavailable } from './board-notices.js';
import { discordDecisionAccess, discordThreadAccess, interactDecisions } from './discord-decisions.js';
import { interactTaskBrowser, interactTaskHistory, discordLabelPairs } from './discord-task-browser.js';
import { labelEdits, planLabels } from './board-labels.js';
import { interactAssignment } from './discord-assignments.js';
import { interactPlan } from './discord-plans.js';
import { interactSpaces } from './discord-spaces.js';
import { interactDirectMessages } from './discord-direct-messages.js';
import { interactAgentChat } from './discord-agent-chat.js';
import { interactPresence } from './discord-presence.js';
import { interactActivity } from './discord-activity.js';
import { interactSearch } from './discord-search.js';
import { interactOperations } from './discord-operations.js';
import { interactNotes } from './discord-notes.js';
import { BoardService, isCardLaunch, nativeCardControls } from './board-service.js';
import { taskStates, type BoardEntry } from './board.js';
import { DiscordBoardReactions, discordReactionSnapshot } from './discord-reactions.js';
import { BoardInbox } from './board-inbox.js';
import { Swarm } from './swarm.js';
import { card, compact, compactError, deliveryNonce, inline, replyReceipts } from './render.js';
import { approvalMenu } from './approvals.js';
import { DiscordApprovalReviews } from './discord-approval-review.js';
import { textModal, actionRow, textInput, renderedFooter, discordPayload, discordEditPayload, prepareDiscordPayload, asDiscordEdit } from './components.js';
import { goalCard, parseGoalControl } from './goals.js';
import { modelPickerPayload, parseModelControl } from './models.js';
import { InputCapacityError, Store, type SteerStatus } from './store.js';
import { type IncomingMedia, type InputAttachment, downloadBoardAttachment, discordMediaURL, MediaRetryError, prepareIncomingMedia } from './inbound-media.js';
import { InboundMediaCache } from './inbound-cache.js';
import { discordNotFound, InactiveBoardPost, MissingMessageError, MissingThreadError, temporaryUploadFailure, uploadRejected } from './chat.js';
import { artifactUploads } from './artifacts.js';
import { rejectedReviewNotice, retryingReviewNotice, withoutGeneratedFile } from './uploads.js';
import { storedApproval, sameNamedFile, type Binding, type ChatPort, type Delivery, type DeliveryReceipt, type ThreadDescriptor, type UploadedFile, type UploadFile } from './types.js';

const taskForms = new Map<string, { actor: 'owner' | 'holder'; title: string }>([
  ['cancel', { actor: 'owner', title: 'Cancel task' }], ['hold', { actor: 'owner', title: 'Hold task' }],
  ['complete', { actor: 'holder', title: 'Complete task' }], ['fail', { actor: 'holder', title: 'Report task failure' }]
]);
const accountControls = new Set(['dx:enroll', 'dx:profile']);
const sourceControls = new Set(['dx:inbox', 'dx:act', 'dx:search', 'dx:notes', 'dx:browse', 'dx:plan', 'dx:board']);
const transferCommands: ReadonlySet<string> = new Set<BoardSlashRoute>([
  'task/history', 'task/create', 'task/assign', 'task/reply', 'board/operations', 'board/guest',
  'board/space', 'board/chat', 'board/dm', 'board/agent-access', 'board/member-access', 'board/rotate'
]);

const mediaRetryWindowMs = 2 * 60_000;
interface InboxSource { userId: string; name: string; content: string; attachments: [string, InputAttachment][] }

type DiscordPayload = ReturnType<typeof prepareDiscordPayload>;
type ReceiptFooter = { exact: string } | { marker: string };
type MessageWrite = { kind: 'send'; nonce: string } | { kind: 'edit'; id: string };

function requiresDeliveryCheck(delivery: Delivery, kind: MessageWrite['kind']): boolean {
  const task = delivery.boardTask;
  return Boolean((kind === 'send' && delivery.swarmRun) || task?.audit || task?.contributor || task?.publication || task?.managedReply);
}

function turnControlCard(content: string, tone: 'success' | 'warning'): Delivery {
  return card(content, { title: 'Diswarm', hideHeader: true, tone });
}

const withoutFiles = (delivery: Delivery, retrying: boolean): Delivery => ({ ...withoutGeneratedFile(delivery), artifacts: undefined,
  artifactNotes: [...delivery.artifactNotes ?? [], ...(delivery.file?.requiredForActions
    ? [retrying ? retryingReviewNotice : rejectedReviewNotice]
    : [retrying ? 'Attachments are temporarily unavailable. Diswarm is retrying automatically; you do not need to do anything.'
      : 'Discord rejected the file upload; the text reply is shown here.',
      ...(!retrying && delivery.file ? ['The full text attachment could not be delivered.'] : [])])] });

function hasReceiptFooter(message: Message, receipt: ReceiptFooter) {
  return message.components.some(part => {
    const group = part.toJSON();
    if (group.type !== ComponentType.Container) return false;
    if ('exact' in receipt) return group.components.findLast(c => c.type === ComponentType.TextDisplay)?.content === receipt.exact;
    const last = group.components.at(-1);
    return last?.type === ComponentType.TextDisplay && last.content.startsWith('-# ') && last.content.endsWith(' · ' + receipt.marker);
  });
}

function containerText(parts: { toJSON(): APIMessageComponent }[]) {
  return parts.flatMap(part => {
    const group = part.toJSON();
    return group.type === ComponentType.Container ? group.components.filter(c => c.type === ComponentType.TextDisplay).map(c => c.content) : [];
  });
}

/** V2 file/gallery uploads may be present only in components, with an empty attachments collection. */
function messageFiles(message: Message): { id: string; name: string; url?:string }[] {
  const files = [...message.attachments?.values() ?? []].map(a => ({ id: a.id, name: a.name, url:a.url }));
  const media = (item: APIUnfurledMediaItem, name?: string | null) => {
    if (item.attachment_id && name && !files.some(file => file.id === item.attachment_id)) {
      files.push({ id: item.attachment_id, name, url:item.url ?? item.proxy_url });
    }
  };
  const visit = (component: APIMessageComponent) => {
    if (component.type === ComponentType.File) media(component.file, component.name);
    // Our outgoing gallery sets its item description to the upload filename.
    else if (component.type === ComponentType.MediaGallery) component.items.forEach(item => media(item.media, item.description));
    if ('components' in component) component.components.forEach(visit);
  };
  for (const component of message.components ?? []) visit(component.toJSON());
  return files;
}

export class DiscordAdapter implements ChatPort {
  private approvalReviews = new DiscordApprovalReviews();
  private swarm?: Swarm;
  private forumPublisher?: ReturnType<typeof discordPlanPublisher>;
  readonly client:Client;
  private parent?: TextChannel;
  private sessionForum?: ForumChannel;
  private moved?: Promise<string>;
  private bridge?: Bridge;
  private boardInbox?: BoardInbox;
  private nativeCards?: Promise<void>;
  private inboxTimer?: ReturnType<typeof setInterval>;
  private recovery?: Promise<void>;
  private closed = false;
  private buffered = new Map<string, Message[]>();
  private incoming = new Map<string, Promise<void>>();
  private threadInputs = new Map<string, Promise<void>>();
  private unconfirmedSteerEdits = new Map<string, Promise<unknown>>();
  private mediaCache?: InboundMediaCache;
  private get media(): InboundMediaCache { return this.mediaCache ??= new InboundMediaCache(this.store, this.config.stateDir, this.config.inbound); }
  constructor(private config: Config, private store: Store, private board?: BoardService) {
    const intents=[GatewayIntentBits.Guilds,GatewayIntentBits.GuildMessages,GatewayIntentBits.MessageContent];
    if (config.boardForumId) intents.push(GatewayIntentBits.GuildMessageReactions);
    this.client=new Client({intents,partials:[Partials.Message],allowedMentions:{parse:[],repliedUser:false}});
  }
  boardMessageDelivered(channel:string,message:string) {
    void this.boardInbox?.projected(channel,message).catch(error=>console.error('Board reaction recovery:',error));
  }

  async login(token: string): Promise<void> {
    const ready = Promise.withResolvers<void>();
    const errors = new Map([
      [4014, 'Enable Message Content Intent in the Discord Developer Portal bot settings, then restart Diswarm'],
      [4004, 'Discord rejected the bot token'], [4013, 'Discord rejected the requested Gateway intents'],
    ]);
    const disconnected = ({ code }: { code: number }) => {
      const message = errors.get(code);
      if (message) ready.reject(new Error(message));
    };
    const timer = setTimeout(() => ready.reject(new Error('Discord Gateway connection timed out')), 30_000);
    const connected = () => ready.resolve();
    this.client.once(Events.ClientReady, connected);
    this.client.once(Events.Error, ready.reject);
    this.client.on(Events.ShardDisconnect, disconnected);
    try { await Promise.all([this.client.login(token), ready.promise]); }
    finally {
      clearTimeout(timer);
      this.client.off(Events.ClientReady, connected);
      this.client.off(Events.Error, ready.reject);
      this.client.off(Events.ShardDisconnect, disconnected);
    }
    const channel = await this.client.channels.fetch(this.config.channelId);
    if (channel?.type !== ChannelType.GuildText || channel.guildId !== this.config.guildId) throw new Error('channelId must identify a text channel in the configured guild');
    this.parent = channel;
    if (this.config.sessionForumId) {
      const forum = await this.client.channels.fetch(this.config.sessionForumId);
      if (forum?.type !== ChannelType.GuildForum || forum.guildId !== this.config.guildId)
        throw new Error('sessionForumId must identify a forum channel in the configured guild');
      this.sessionForum = forum;
    }
    const command = diswarmCommand(this.config, this.store.db);
    const commands = channel.guild.commands;
    const registered = await commands.fetch();
    const old = registered.find(c => c.type === ApplicationCommandType.ChatInput && c.name === 'codex');
    const current = registered.find(c => c.type === ApplicationCommandType.ChatInput && c.name === 'diswarm');
    if (old && !current) await commands.edit(old.id, command.toJSON());
    else await commands.create(command);
  }
  private connectBoard(bridge: Bridge, forum: string): void {
    this.board = new BoardService(this.store, forum, () => { void bridge.flush(); }, this.config,
      (owner,channel,mode,message) => discordDecisionAccess(this.client,this.config,owner,channel,mode,message),
      (owner,marker,retry,allowed) => this.inboxNotice(owner,forum,marker,retry,allowed),
      (kind,id)=>discordDirectoryNames(this.client,this.config.guildId,forum,kind,id));
    this.board.onNativeCard = () => { void this.deliverNativeCards().catch(error => console.error('Native task card:',error)); };
    this.board.listen(this.config.stateDir);
    if (this.config.swarm || hasTable(this.store.db, 'board_workers'))
      this.swarm = new Swarm(bridge, this.board, this.taskPostPublisher());
    this.board.onMemberReinstated=()=>{void this.boardInbox?.retryPending().catch(error=>console.error('Board pending messages:',error));};
    const inbox = (this.boardInbox = new BoardInbox(
      this.board,
      this.store,
      this.config,
      id => this.channel(id, false, true, forum), work => this.media.run(work),
      new DiscordBoardReactions(
              this.store,
              this.board,
        this.config,
        discordReactionSnapshot(this.client.rest, new Set(this.config.allowedUserIds))
      )
    ));
    // Dispatch events include IDs even for posts, users and reactions absent from discord.js caches.
    for (const [event,action] of [[GatewayDispatchEvents.MessageReactionAdd,'add'],[GatewayDispatchEvents.MessageReactionRemove,'remove'],
      [GatewayDispatchEvents.MessageReactionRemoveAll,'clear'],[GatewayDispatchEvents.MessageReactionRemoveEmoji,'clear']] as const) {
      this.client.ws.on(event,data=>{void inbox.observeReaction(action,data).catch(error=>console.error('Board reaction:',error));});
    }
    const recoverBoard = () => { void inbox.catchUp().catch(error => console.error('Board history recovery:', error)); };
    this.client.on(Events.ShardResume, recoverBoard);
    this.client.on(Events.ShardReady, recoverBoard);
    this.client.on(Events.MessageUpdate, (_, msg) => {
      if (msg.guildId === this.config.guildId) void inbox.receive(msg).catch(error => console.error('Board edit:', error));
    });
    this.client.ws.on(GatewayDispatchEvents.MessageDelete, (data) => {
      void inbox
        .observeRemovals(data.guild_id, data.channel_id, [data.id])
        .catch((error) => console.error('Board delete:', error));
    });
    this.client.ws.on(GatewayDispatchEvents.MessageDeleteBulk, (data) => {
      void inbox
        .observeRemovals(data.guild_id, data.channel_id, data.ids)
        .catch((error) => console.error('Board bulk delete:', error));
    });
    recoverBoard();
  }
  connect(bridge: Bridge): void {
    this.bridge = bridge;
    if (this.config.boardForumId) {
      try { this.connectBoard(bridge, this.config.boardForumId); }
      catch (error) {
        console.error('Task board startup:', error);
        void this.board?.close().catch(error => console.error('Task board shutdown:', error));
        this.board = undefined;
      }
    }
    this.client.on(Events.MessageCreate, msg => {
      const buffer = this.buffered.get(msg.channelId);
      if (buffer) buffer.push(msg);
      else void this.receive(msg).catch(error => console.error(`Discord input: ${error}`));
    });
    this.client.on(Events.InteractionCreate, interaction => { void this.interact(interaction).catch(error => console.error(`Discord interaction: ${error}`)); });
    this.client.on(Events.Error, error => console.error(`Discord: ${error.message}`));
    this.client.on(Events.ThreadDelete, channel => {
      if (this.closed || channel.guildId !== this.config.guildId) return;
      if (this.store.byChannel(channel.id)) {
        void bridge.serial(() => bridge.recoverChannel(channel.id)).catch(error => console.error(`Discord thread recovery: ${error}`));
        return;
      }
      if (this.board && channel.parentId === this.config.boardForumId) {
        if (!this.board.sourceFenced()) this.board.unlink(channel.id);
        return;
      }
      if (channel.parentId !== this.config.channelId) return;
      void bridge.serial(() => bridge.recoverChannel(channel.id)).catch(error => console.error(`Discord thread recovery: ${error}`));
    });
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
    // Unread messages in a session thread are read before it moves into the session forum.
    this.recovery = this.recoverInbox().then(() => { this.moved ??= this.moveSessions(); }).finally(() => { this.recovery = undefined; });
    return this.recovery;
  }
  async hasUserInputAfter(channelId: string, cursor: string, owner: string): Promise<boolean> {
    const channel = await this.channel(channelId, false, true);
    const me = channel.guild.members.me ?? await channel.guild.members.fetchMe();
    if (!channel.permissionsFor(me)?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory]))
      throw Error('Discord message history is unavailable.');
    const after = BigInt(cursor);
    const isInput = (msg: Message) => msg.author.id === owner && !msg.author.bot && !msg.webhookId
      && BigInt(msg.id) > after && Boolean(msg.content.trim() || msg.attachments.size);
    for (;;) {
      const page = await channel.messages.fetch({ after: cursor, limit: 100, cache: false });
      for (const msg of page.values()) {
        if (isInput(msg)) return true;
        if (BigInt(msg.id) > BigInt(cursor)) cursor = msg.id;
      }
      if (page.size < 100) return this.buffered.get(channelId)?.some(isInput) ?? false;
    }
  }
  private async recoverInbox(): Promise<void> {
    try {
      const results = await Promise.allSettled(this.store.bindings().filter(b => !b.parentThreadId).map(async binding => {
        if (!this.bridge!.eligible(binding)) return;
        const buffer: Message[] = [];
        const retry = new Set(this.store.preparingInputIds(binding.threadId));
        this.buffered.set(binding.channelId, buffer);
        try {
          const key = `inbox-cursor:${binding.channelId}`;
          // A Discord thread's snowflake is a natural lower boundary for its messages.
          let cursor = this.store.getMeta(key) ?? binding.channelId;
          const channel = await this.channel(binding.channelId, false, true);
          while (!this.closed) {
            const page = await channel.messages.fetch({ after: cursor, limit: 100 });
                const ordered = [...page.values()].sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
            for (const msg of ordered) {
              if (this.closed) break;
              await this.receive(msg);
                  if (retry.has(msg.id) && this.config.allowedUserIds.includes(msg.author.id)) retry.delete(msg.id);
              cursor = msg.id; this.store.setMeta(key, cursor);
            }
            if (page.size < 100) break;
          }
        } catch (error) {
          if (!this.closed && error instanceof MissingThreadError) {
            await this.bridge!.serial(() => this.bridge!.recoverChannel(binding.channelId))
              .catch(error => console.error(`Discord thread recovery for ${binding.channelId}: ${error}`));
          } else console.error(`Discord history recovery for ${binding.channelId}: ${error}`);
        } finally {
              for (const id of retry) {
                if (this.closed) break;
                const input = this.store.inputPreparation(id);
                if (input?.state !== 'preparing' || !input.source) continue;
                const source: InboxSource = JSON.parse(input.source);
                if (!this.permitsInput(binding, source.userId)) {
                  this.store.dropPreparingInput(id);
                  continue;
                }
                await this.runInput(id, binding.threadId, () => this.prepareInput(id, source)).catch((error) =>
                  console.error(`Discord inbox recovery for ${id}: ${error}`)
                );
              }
          // Keep this channel gated until its whole backlog is drained; other
          // channels can deliver while this one's history/download is pending.
          while (!this.closed && buffer.length) await this.receive(buffer.shift()!).catch(error => console.error(`Discord input: ${error}`));
          this.buffered.delete(binding.channelId);
        }
      }));
      for (const result of results) if (result.status === 'rejected') console.error(`Discord history recovery: ${result.reason}`);
    } catch (error) { console.error(`Discord history recovery: ${error}`); }
  }
  private permitsInput(binding: Binding, userId: string): boolean {
    return this.bridge!.runtimes.canUse(binding, userId);
  }
  private receive(msg: Message): Promise<void> {
    if (this.closed || !this.bridge || msg.guildId !== this.config.guildId || msg.author.bot || msg.webhookId) return Promise.resolve();
    // A session post can share the board forum; it is not a task, so the session gets its messages.
    const binding = this.store.byChannel(msg.channelId);
    if (!binding && this.boardInbox && threadIn(msg.channel, this.config.boardForumId)) return this.boardInbox.receive(msg);
    if (!binding || !this.permitsInput(binding, msg.author.id)) return Promise.resolve();
    const input = this.store.inputPreparation(msg.id);
    if (input && input.threadId !== binding.threadId) return Promise.resolve();
    if (input && input.state !== 'preparing') return Promise.resolve();
    if (!input && !msg.content.trim() && !msg.attachments?.size) {
      return this.runInput(msg.id, binding.threadId, () => this.warnEmpty(msg));
    }
    const source: InboxSource = input?.source ? JSON.parse(input.source) : {
      userId: msg.author.id, name: msg.member?.displayName ?? msg.author.username, content: msg.content,
      attachments: Array.from(msg.attachments ?? [], ([id, { name, url, contentType, size }]) => [id, { name, url, contentType, size }]),
    };
    if (!input) this.store.reserveInput(msg.id, binding.threadId, JSON.stringify(source));
    else for (const [id, file] of source.attachments) file.url = msg.attachments?.get(id)?.url ?? file.url;
    return this.runInput(msg.id, binding.threadId, async () => {
      try {
        const reaction = await this.prepareInput(msg.id, source);
        if (reaction) await msg.react(reaction);
      } catch (error) {
        await msg.reply({ content: compact(String(error)), allowedMentions: { parse: [], repliedUser: false } });
        throw error;
      }
    });
  }
  private runInput(id: string, threadId: string, work: () => Promise<unknown>): Promise<void> {
    return shareInFlight(this.incoming, id, () => {
      const prior = this.threadInputs.get(threadId);
      const active = (prior ? prior.then(work, work) : work()).then(() => {});
      this.threadInputs.set(threadId, active);
      return active.finally(() => { if (this.threadInputs.get(threadId) === active) this.threadInputs.delete(threadId); });
    });
  }
  private async warnEmpty(msg: Message): Promise<void> {
      const key = `non-text-reply:${msg.id}`;
      if (this.store.getMeta(key)) return;
          await msg.reply({ content: 'This message has no text or file attachment to forward.',
            nonce: deliveryNonce(key), enforceNonce: true, allowedMentions: { parse: [], repliedUser: false } });
          this.store.setMeta(key, 'sent');
  }
  private async prepareInput(id: string, source: InboxSource): Promise<string | undefined> {
    const input = this.store.inputPreparation(id);
    if (input?.state !== 'preparing') return;
    const expired = () => input.retryUntil !== null && Date.now() >= input.retryUntil;
    try {
      // Media work is bounded and runs outside the bridge queue, so downloads do
      // not hold up approval decisions or Codex events.
      const media: IncomingMedia = source.attachments.length
        ? await this.media.run(() => prepareIncomingMedia(new Map(source.attachments), fetch, { cache: this.media, inputId: id, cacheOnly: expired() }))
        : { previews: [], notes: [], warnings: [] };
      const result = await this.bridge!.serial(async () => {
        const channelId = this.store.binding(input.threadId)!.channelId;
        const submit = (previews: IncomingMedia['previews']) => {
          const notes = [...media.notes, ...previews.map(preview => preview.caption)];
          const text = [source.content, ...(notes.length ? [`[Discord media]\n${notes.join('\n')}`] : [])].filter(Boolean).join('\n\n');
          const notice = media.warnings.length ? card(media.warnings.join('\n'), { title: 'Media input', tone: 'warning' }) : undefined;
          return this.bridge!.submit(channelId, id, source.userId, source.name, text, previews.map(preview => preview.image), notice);
        };
        try { return await submit(media.previews); }
        catch (error) {
          if (!(error instanceof InputCapacityError) || !media.previews.length || (!expired() && !media.originals?.length)) throw error;
          const warning = media.originals?.length ? 'Image preview storage is full; saved original files are available for analysis.'
            : `Image previews unavailable for ${source.attachments.map(([, file]) => JSON.stringify(file.name)).join(', ')}: preview storage is full.`;
          media.notes.push(warning); media.warnings.push(warning);
          return await submit([]);
        }
      });
      if (result !== 'duplicate') return result === 'unknown' || media.warnings.length ? '⚠️' : '📥';
    } catch (error) {
      if (error instanceof MediaRetryError || error instanceof InputCapacityError) {
        this.store.delayInput(id, this.store.binding(input.threadId)!.channelId, Date.now() + mediaRetryWindowMs,
          card('This attachment is delayed. Diswarm will retry automatically for up to two minutes. Later messages in this thread will follow it.', { title: 'Media delayed', tone: 'warning' }));
        return;
      }
      throw error;
    }
  }
  private async recoveredFile(interaction: ChatInputCommandInteraction) {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const forum = this.config.boardForumId, artifacts = this.config.artifacts ?? defaultArtifacts;
    if (!this.board || !forum || !artifacts.enabled || !inBoardForum(interaction, forum)) {
      await interaction.editReply('Open the task forum to download a recovered file.');
      return;
    }
    try {
      const file = await this.board.recoveredFile(
        interaction.options.getString('origin', true), interaction.options.getString('upload', true), { member: interaction.user.id }
      );
      if (file.bytes.length > artifacts.maxFileBytes) throw new Error('File exceeds the configured Discord limit.');
      await interaction.editReply({ files: [{ name: file.name, attachment: file.bytes }], allowedMentions: { parse: [] } });
    } catch {
      await interaction.editReply('Recovered file unavailable.');
    }
  }
  private readonly panels = panelRoutes([
    [['board/recovered-file'], commandPanel(i => this.recoveredFile(i))],
    [['run/*', 'dx:run'], i => interactRun(i, this.swarm?.runs, this.config, (member, id, mode) => this.runSessionAccess(member, id, mode))],
    [['board/guest', 'dx:guest'], buttonPanel(i => interactGuests(i, this.board))],
    [['board/member-access', 'dx:member-access'], buttonPanel(i => interactMemberAccess(i, this.board))],
    [['board/agent-access', 'dx:agent-access'], buttonPanel(i => interactAgentAccess(i, this.board))],
    [['board/invitations', 'dx:enroll'], menuPanel(i => interactEnrollment(i, this.board))],
    [['board/presence', 'dx:presence'], menuPanel(i => interactPresence(i, this.board))],
    [['board/activity', 'dx:act'], buttonPanel(i => interactActivity(i, this.board))],
    [['board/search', 'board/directory', 'dx:search'], buttonPanel(i => interactSearch(i, this.board))],
    [['board/operations', 'dx:ops'], buttonPanel(i => interactOperations(i, this.board, this.config))],
    [['board/space', 'dx:space'], i => interactSpaces(i, this.board, this.config)],
    [['board/dm', 'dx:dm'], i => interactDirectMessages(i, this.board)],
    [['board/chat', 'dx:chat'], i => interactAgentChat(i, this.board)],
    [['board/*', 'dx:inbox'], i => interactDecisions(i, this.board?.decisions, this.config.boardForumId)],
    [['dx:profile'], componentForm(i => interactProfile(i, this.board))],
    [['dx:correction'], componentForm(i => interactCorrection(i, this.board, this.config.boardForumId))],
    [['task/reply', 'dx:reply'], formPanel(i => interactTaskReply(i, this.board, this.config.boardForumId))],
    [['task/history', 'dx:history'], buttonPanel(i => interactTaskHistory(i, this.board, this.config.boardForumId))],
    [['task/notes', 'dx:notes'], i => interactNotes(i, this.board, this.config.boardForumId)],
    [['task/list', 'task/labels', 'task/reactions', 'dx:browse'], formPanel(i =>
      interactTaskBrowser(i, this.board, this.config.boardForumId, i.isChatInputCommand() ? this.boardInbox?.reactions : undefined))],
    [['task/assign', 'dx:assign'], menuPanel(i => interactAssignment(i, this.board, this.config))],
    [['task/plan', 'task/plan-status', 'task/needs', 'dx:plan'], formPanel(i => interactPlan(i, this.board, this.config.guildId, this.config.boardForumId))],
    [['task/*', 'dx:board'], formPanel(i => this.interactBoard(i))]
  ]);

  private async interact(interaction: Interaction): Promise<void> {
    if (this.closed) return;
    if (interaction.isAutocomplete?.()) {
      const group = interaction.options.getSubcommandGroup(false);
      if (this.panels.has(group + '/*') && this.board?.memberAccess.status(interaction.user.id).suspended) return interaction.respond([]);
      if (group === 'board') {
        const sub = interaction.options.getSubcommand();
        if (sub === 'agent-access') return autocompleteAgentAccess(interaction, this.board, this.config.guildId);
        if (sub === 'space') return autocompleteSpaceRecipient(interaction, this.board, this.config);
      }
      return autocompleteRun(interaction, this.swarm?.runs, this.config);
    }
    if (!interaction.isChatInputCommand() && !interaction.isButton() && !interaction.isModalSubmit() && !interaction.isStringSelectMenu?.()) return;
    const slash = interaction.isChatInputCommand();
    if (slash ? !['diswarm', 'codex'].includes(interaction.commandName) : !interaction.customId.startsWith('dx:')) return;
    if (interaction.guildId !== this.config.guildId || !this.config.allowedUserIds.includes(interaction.user.id)) {
      await interaction.reply({ content: 'You are not configured to control this bot.', flags: MessageFlags.Ephemeral }); return;
    }
    const group = slash ? interaction.options.getSubcommandGroup?.(false) : undefined;
    const [, controlPath = '', component = ''] = slash ? [] : /^((dx:[^:]+)(?::[^:]+)?):/.exec(interaction.customId) ?? [];
    if (component === 'dx:review' && (interaction.isButton() || interaction.isModalSubmit()))
      return this.approvalReviews.interact(this.bridge!, interaction);
    const family = slash ? group + '/*' : component;
    const boardAction = this.panels.has(family) && !accountControls.has(family);
    if(boardAction && this.board) {
      const access=this.board.memberAccess.status(interaction.user.id);
      const stalePrivateControl=access.version>0 && !slash &&
        interaction.message?.flags?.has(MessageFlags.Ephemeral) && interaction.message.createdTimestamp<=access.at;
      if(access.suspended || stalePrivateControl) {
        await interaction.reply({content:access.suspended?'Your access to this Board is suspended.':'Your Board access changed. Reopen this private control.',flags:MessageFlags.Ephemeral});return;
      }
    }
    const sub = slash ? interaction.options.getSubcommand(false) : undefined;
    const boardCommand = group === 'board' || group === 'task';
    const commandPath = group + '/' + sub;
    const channelId = interaction.channelId!;
    const needsSource = slash ? boardCommand && !transferCommands.has(commandPath) : sourceControls.has(component);
    if (needsSource && this.board?.transferred()) {
      const allowed = !slash && (interaction.customId.startsWith('dx:inbox:'+this.board.tasks.forum+':'+interaction.user.id+':activate:') ||
        nativeCardControls.has(controlPath));
      if (!allowed) {
        await interaction.reply({ content: 'This task control is unavailable during the writer transfer.', flags: MessageFlags.Ephemeral });
        return;
      }
    }
    const panel = this.panels.get(slash ? commandPath : controlPath) ?? this.panels.get(family);
    const handled = panel?.(interaction);
    if (handled) return handled;
    if (channelId !== this.config.channelId && !this.store.byChannel(channelId)) {
      await interaction.reply({ content: 'Use the configured Diswarm channel or a linked thread.', flags: MessageFlags.Ephemeral }); return;
    }
    if (slash && (sub === 'steer' || sub === 'stop')) return this.interactTurnControl(interaction, sub);
    try {
      if (interaction.isButton() && interaction.customId.startsWith('dx:cancel-continue:')) {
        const token = interaction.customId.slice('dx:cancel-continue:'.length);
        await interaction.deferUpdate();
        await this.bridge!.serial(async () => this.bridge!.cancelContinuation(channelId, interaction.user.id, token));
        void this.bridge!.flush();
        return;
      }
      if (sub === 'model' || component === 'dx:model') return await this.interactModel(interaction);
      if (sub === 'goal' || component === 'dx:goal') return await this.interactGoal(interaction);
      if (interaction.isStringSelectMenu?.()) return;
      if (!slash && !this.config.approverUserIds.includes(interaction.user.id)) {
        await interaction.reply({ content: 'You are not configured as an approver', flags: MessageFlags.Ephemeral });
        return;
      }
      if (interaction.isButton() && interaction.customId.endsWith(':answer')) {
        const token = interaction.customId.split(':')[1]!;
        const approval = this.bridge!.reviewApproval(token, channelId, interaction.user.id);
        const p = storedApproval(approval);
        if (approval.reviewDelivery !== 'ready' || !approvalMenu(p).card.some(choice => choice.action === 'answer')) throw new Error('The full input request has not been delivered here. Its prompt card explains the delivery status.');
        const fields = p.params.questions!.map((q, index) =>
          textInput(String(index), compact(q.header || q.question, 45), 4000, TextInputStyle.Paragraph)
            .setPlaceholder(compact((q.multiSelect ? 'One or more, comma-separated: ' : '') + (q.options?.map(o => o.label).join(' / ') || q.question), 100)));
        await interaction.showModal(textModal(`dx:${token}:answer`, 'Answer the agent', ...fields)); return;
      }
      if (slash) await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      else await interaction.deferUpdate();
      const bridge = this.activeBridge();
      let result = 'Done';
      let delivery: Delivery | undefined;
      if (slash) {
        // This read can wait on the account service without delaying approvals or turns.
        if (sub === 'usage') delivery = await bridge.usage(channelId, interaction.user.id);
        else if (sub === 'mode') result = await bridge.serial(() => bridge.permissionMode(channelId, interaction.user.id, interaction.options.getString('mode', true)));
        else if (sub === 'sessions') {
          const id = interaction.options.getString('link')?.trim();
          if (id) {
            const binding = await bridge.serial(() => bridge.linkSession(id, interaction.user.id));
            result = `Connected to <#${binding.channelId}>`;
          } else {
            delivery = await bridge.serial(async () => {
              const sessions = await bridge.availableSessions(interaction.user.id);
              const entries = sessions.map(t => {
                const binding = this.store.binding(t.id);
                const name = t.agentNickname || t.name || basename(t.cwd) || 'Session';
                return `${inline(name)} · ${t.status.type} · ${inline(t.id)}${binding ? ` · <#${binding.channelId}>` : ''}`;
              });
              return card(entries.join('\n') || 'No eligible sessions are loaded.', { title: 'Agent sessions' }, 'sessions.txt');
            });
          }
        } else if (sub === 'status') {
          const providers = bridge.runtimes.status(interaction.user.id);
          const binding = this.store.byChannel(channelId);
          if (binding && bridge.runtimes.canUse(binding, interaction.user.id)) providers.push(bridge.runtimes.controls(binding, interaction.user.id));
          const accessible = this.store.bindings().filter(b => bridge.runtimes.canUse(b, interaction.user.id));
          const pending = this.store.pendingApprovals().filter(a => {
            const b = this.store.binding(a.threadId);
            return b && bridge.approvalActive(b, a, interaction.user.id);
          });
          result = [...providers, `Linked agents you can use: ${accessible.length}`, `Prompts you can review: ${pending.length}`,
            `Blocked deliveries: ${this.store.blockedDeliveries().length}`].join('\n');
        } else {
          throw new Error('This command is no longer available. Open /diswarm to see the current commands.');
        }
      } else {
        const [, token, action] = interaction.customId.split(':');
        let answers: Record<string, string> | undefined;
        if (interaction.isModalSubmit()) {
          const approval = this.store.approval(token!);
          if (!approval) throw new Error('Unknown prompt');
          const packet = storedApproval(approval);
          answers = Object.fromEntries(packet.params.questions!.map((q, i) => [q.id, interaction.fields.getTextInputValue(String(i))]));
        }
        await bridge.serial(() => bridge.decide(token!, action!, channelId, interaction.user.id, answers, interaction.id));
        void bridge.flush();
        return;
      }
      await interaction.editReply(discordEditPayload(delivery ?? card(result, { title: 'Diswarm', tone: 'info' }), [], [], this.config.artifacts));
    } catch (error) {
      const content = compactError(error);
      const failure = card(content, { title: 'Unable to complete that action', tone: 'warning' });
      if (!slash) {
        const privateSource = interaction.message?.flags.has(MessageFlags.Ephemeral) ?? true;
        const payload = { ...discordPayload(failure), flags: privateSource
          ? MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral : MessageFlags.IsComponentsV2 };
        if (interaction.deferred || interaction.replied) await interaction.followUp(payload);
        else await interaction.reply(payload);
      } else if (interaction.deferred || interaction.replied) await interaction.editReply(discordEditPayload(failure));
      else await interaction.reply({ content, flags: MessageFlags.Ephemeral });
    }
  }
  private taskPostPublisher() {
    return this.forumPublisher ??= discordPlanPublisher(this.client,this.config);
  }
  deliverNativeCards(): Promise<void> {
    if (this.nativeCards) return this.nativeCards;
    this.nativeCards = this.flushNativeCards().finally(() => { this.nativeCards = undefined; });
    return this.nativeCards;
  }
  private async flushNativeCards() {
    for (let count = 0; !this.closed && count < 25; count++) {
      const edited = await this.board?.deliverNativeCards(async (task, message) => {
          const edited = await this.edit(
            task.channel!,
            message,
            this.board!.taskCard(task, true, this.board!.operations().draining)
          );
          if (edited?.retryAttachments) throw new Error('The native task card has pending attachments.');
        },
        async (task, retry) => {
          const payload = this.board!.taskCard(task, true, this.board!.operations().draining);
        if(retry) {
          const channel=await this.deliveryChannel(task.channel!,payload);
          const existing=await this.recoverReceipt(channel, { exact: renderedFooter(task.id, payload.card?.tone) }, task.recordAfter!);
            if (!(await this.board!.postAccess(task.owner.slice(8), task.channel!, 'write')))
              throw new Error('The task post is unavailable to its creator.');
            if (existing) {
              const result = await this.edit(task.channel!, existing, payload);
              if (result?.retryAttachments) throw new Error('The native task card has pending attachments.');
              return existing;
            }
          }
          const sent = await this.send(task.channel!, payload, deliveryNonce('native-task:' + task.id));
          if (typeof sent !== 'string' && (sent.retryAttachments || sent.needsEdit))
            throw new Error('The new task card needs another edit.');
          return typeof sent === 'string' ? sent : sent.id;
        },
        async (channel,payload,retry,existing)=>{
          let message=existing;
          if(!message) {
            const sent=await this.send(channel,payload,deliveryNonce('native-reply:'+payload.boardTask!.managedReply!.marker),false,retry);
            if(typeof sent==='string') return {id:sent,complete:true};
            message=sent.id;
            if(!sent.needsEdit) return {id:message,complete:!sent.retryAttachments};
          }
          const receipt=await this.edit(channel,message,payload);
          return {id:message,complete:!receipt?.retryAttachments};
        }
      );
      if (!edited) break;
    }
  }
  private async boardControl(board: BoardService, interaction: ButtonInteraction | ModalSubmitInteraction, actor: string): Promise<void> {
    const [, , action, id, epochText, state, holdVersion] = interaction.customId.split(':');
    const epoch = Number(epochText);
    const bound = board.inThread(interaction.channelId!);
    let acknowledged = false;
    try {
      if (!action || !bound || bound.id !== id || !Number.isSafeInteger(epoch) || epoch < 0) throw new Error('This control belongs to another task');
      const task = board.transferred() && interaction.isButton() ? await board.readTask(id!) : bound;
      const form = taskForms.get(action);
      if (interaction.isButton() && form) {
        if (form.actor === 'owner' && task.owner !== actor) throw new Error(`Only the task creator can ${action} it`);
        if (form.actor === 'holder' && (task.holder !== actor || task.state !== 'claimed')) throw new Error('This claim is no longer yours');
        if (epoch !== task.epoch || (form.actor === 'owner' && state !== task.state) ||
            (action === 'hold' && String(task.holdRevision ?? 0) !== holdVersion)) throw new Error('This task control is out of date');
        const complete = action === 'complete';
        const input = textInput('reason', complete ? 'Result (optional)' : 'Reason', 2000, TextInputStyle.Paragraph, !complete);
        const modal = textModal(interaction.customId, form.title, input);
        if (action === 'hold') modal.addComponents(actionRow(
          textInput('kind', 'Hold kind (optional)', 64, TextInputStyle.Short, false)));
        await interaction.showModal(modal); return;
      }
      if (!interaction.isButton() && (!interaction.isFromMessage() || !form)) throw new Error('Unknown task form');
      await interaction.deferUpdate();
      acknowledged = true;
      if (this.closed || board.inThread(interaction.channelId!)?.id !== id)
        throw new Error('This task post is no longer active');
      const reason = interaction.isButton() ? undefined : interaction.fields.getTextInputValue('reason');
      if (isCardLaunch(action)) {
        if (!this.swarm) throw new Error('Swarm launches are disabled');
        if (!this.config.swarm?.launcherUserIds.includes(interaction.user.id)) throw new Error('Only a configured swarm launcher can start a worker');
        if (task.state === 'ready' && task.epoch === epoch) await this.boardInbox?.scan(task);
        if (this.closed || board.inThread(interaction.channelId!)?.recordAfter !== task.recordAfter)
          throw new Error('This task post is no longer active');
        await this.swarm.launch(interaction.user.id, interaction.id, interaction.channelId!, id, epoch, state, action);
      } else if (action === 'hold' && interaction.isModalSubmit()) {
        board.act(actor,interaction.id,{action,id,reason:reason!,kind:interaction.fields.getTextInputValue('kind').trim() || undefined,
          expectedState:state,expectedEpoch:epoch,expectedRevision:Number(holdVersion)});
      } else if (action === 'unblock') {
        if (state === undefined && task.ownerHold) throw new Error('This question is no longer active');
        await board.ownerControl(actor, interaction.id, {
          action,
          id,
          epoch,
          expectedRevision: state === undefined ? undefined : Number(state)
        });
      } else if (action === 'cancel' || action === 'reopen') {
        if (!state) throw new Error('This task control is out of date');
        const control = { id, expectedEpoch: epoch, expectedState: state };
        await board.ownerControl(actor, interaction.id, action === 'cancel' ? { action, ...control, reason } : { action, ...control });
        if (board.transferred()) {
          try { await this.deliverNativeCards(); }
          catch { throw new Error('The task change was recorded. A card update is queued for retry.'); }
        }
      } else await board.workerControl(actor, interaction.id, action, id, epoch, reason);
    } catch (error) {
      const response = { content: compactError(error), flags: MessageFlags.Ephemeral as const, allowedMentions: { parse: [] } };
      if (acknowledged) await interaction.followUp(response);
      else await interaction.reply(response);
    }
  }
  private async interactBoard(interaction: ChatInputCommandInteraction | ButtonInteraction | ModalSubmitInteraction): Promise<void> {
    const board = this.board;
    const forum = this.config.boardForumId;
    const channel = threadIn(interaction.channel, forum);
    if (!board) {
      await interaction.reply({ content: 'The task board is unavailable on this host.', flags: MessageFlags.Ephemeral });
      return;
    }
    if (!channel) {
      await interaction.reply({ content: 'Use a post in the configured task forum.', flags: MessageFlags.Ephemeral });
      return;
    }
    const actor = `discord:${interaction.user.id}`;
    if (!interaction.isChatInputCommand()) return this.boardControl(board, interaction, actor);
    await interaction.deferReply();
    try {
      if (this.closed) throw new Error('Diswarm is shutting down');
      const parent = channel.parent ?? await this.client.channels.fetch(forum!);
      if (parent?.type !== ChannelType.GuildForum || parent.guildId !== this.config.guildId) throw new Error('Use the configured task forum');
      const sub = interaction.options.getSubcommand();
      let task;
      if (sub === 'link') {
        const id = interaction.options.getString('id', true);
        const current = board.tasks.get(id);
        if (current.channel && current.channel !== channel.id) {
          try { await this.channel(current.channel, false, true, forum); }
          catch (error) {
      if (!(error instanceof MissingThreadError)) throw error;
            board.unlink(current.channel);
          }
        }
      if (this.closed) throw new Error('Diswarm is shutting down');
        task = board.act(actor, interaction.id, { action: 'link', id, channel: channel.id, recordAfter: interaction.id });
      } else if (sub === 'create') {
        const needs = interaction.options.getString('needs')?.trim().split(/\s+/).filter(Boolean) ?? [];
        const text = interaction.options.getString('text') ?? channel.name;
        const pairs = discordLabelPairs(interaction.options.getString('labels'));
        const create = { action:'create' as const,text,needs,labels:pairs ? planLabels(labelEdits(pairs)) : undefined,assignee:interaction.options.getString('for') ?? undefined,channel:channel.id,recordAfter:interaction.id };
        task = await board.createTask(actor, interaction.id, create, !!interaction.options.getBoolean?.('claim'));
      } else throw new Error('Unknown board action');
      void this.boardInbox?.scan(task).catch(error => console.error('Board history recovery:', error));
      await interaction.editReply('Accepted');
    } catch (error) {
      const response = { content: compactError(error), allowedMentions: { parse: [] } };
      await interaction.editReply(response);
    }
  }
   private async interactTurnControl(interaction: ChatInputCommandInteraction, action: 'steer' | 'stop'): Promise<void> {
     const bridge = this.bridge!;
     const binding = this.store.byChannel(interaction.channelId);
    if (!binding || !bridge.eligible(binding)) {
      await interaction.reply(discordPayload(turnControlCard('Use this command in an eligible linked thread.', 'warning')));
      return;
    }
    const deferred = await interaction.deferReply({ withResponse: true });
    let responseId: string | undefined;
    let result: SteerStatus;
    try {
      if (action === 'steer') responseId = deferred.interaction.responseMessageId ?? (await interaction.fetchReply()).id;
      if (this.closed) throw new Error('Diswarm is shutting down. Try again after it reconnects.');
      result = await bridge.serial(() => bridge.control(binding.channelId, action, interaction.options.getString('message') ?? undefined,
        interaction.user.id, interaction.user.username, interaction.id, responseId));
    } catch (error) {
      const reason = compactError(error);
      await interaction.editReply(discordEditPayload(turnControlCard(reason, 'warning')));
      return;
    }
    if (responseId && result === 'Unconfirmed' && !this.closed) result = this.store.steerStatus(interaction.id) ?? result;
    const edit = interaction.editReply(discordEditPayload(turnControlCard(result, result === 'Accepted' ? 'success' : 'warning')));
    if (responseId && result === 'Unconfirmed') {
      this.unconfirmedSteerEdits.set(responseId, edit);
      try { await edit; } finally { this.unconfirmedSteerEdits.delete(responseId); }
      return;
    }
    await edit;
    if (responseId && !this.closed) this.store.steerReplyDelivered(interaction.id, responseId);
  }
  private activeBridge(): Bridge {
    if (this.closed) throw new Error('Diswarm is shutting down. Try this action again after it reconnects.');
    return this.bridge!;
  }
  private interactModel = menuPanel(async interaction => {
    const channel = interaction.channelId!, actor = interaction.user.id;
    const control = interaction.isChatInputCommand() ? undefined : parseModelControl(interaction.customId);
    const selection = interaction.isStringSelectMenu?.() ? interaction.values : undefined;
    if (control && !!selection !== ['model', 'effort'].includes(control.action)) throw new Error('Unknown model control. Run `/diswarm model` again.');
    await deferPanel(interaction);
    const bridge = this.activeBridge();
    const picker = control ? await bridge.modelAction(channel, actor, control, selection?.[0])
      : await bridge.modelPicker(channel, actor);
    await interaction.editReply(modelPickerPayload(picker));
  });
  private interactGoal = formPanel(async interaction => {
    const bridge = this.bridge!;
    const channelId = interaction.channelId!;
    const reply = async (delivery: Delivery) =>
      (await interaction.editReply(discordEditPayload(delivery, [], [], this.config.artifacts))).id;
    if (interaction.isChatInputCommand()) {
      await interaction.deferReply();
      await this.activeBridge().serial(() => bridge.showGoal(channelId, interaction.user.id, { id: interaction.id, edit: reply }));
      await bridge.flush();
      return;
    }
    const { threadId, version, action } = parseGoalControl(interaction.customId);
    const form = action === 'create' || action === 'budget';
    if (interaction.isButton() && form) {
      // Discord accepts a modal only as the initial response. Cached validation is fast;
      // submission checks the current daemon state again before any mutation.
      const state = bridge.goalForm(channelId, interaction.user.id, threadId, version, action);
      const budget = textInput('budget', 'Total token budget (optional)', 16, TextInputStyle.Short, false)
        .setPlaceholder('Blank removes the explicit budget; host limits still apply');
      if (action === 'budget' && state.goal?.tokenBudget != null) budget.setValue(String(state.goal.tokenBudget));
      await interaction.showModal(action === 'budget' ? textModal(interaction.customId, 'Edit goal budget', budget)
        : textModal(interaction.customId, 'Create session goal', textInput('objective', 'Objective (starts work immediately)', 4000, TextInputStyle.Paragraph), budget));
      return;
    }
    const privateSource = interaction.message?.flags.has(MessageFlags.Ephemeral);
    const newGoalReply = interaction.isModalSubmit() && action === 'create'
      && (privateSource || this.store.goalCard(threadId)?.goal?.status === 'complete');
    if (newGoalReply) await interaction.deferReply();
    else await interaction.deferUpdate();
    try {
      await this.activeBridge().serial(async () => {
        const input: { objective?: string; budget?: string } = {};
        if (interaction.isModalSubmit()) {
          if (!form) throw new Error('Unknown goal form');
          input.budget = interaction.fields.getTextInputValue('budget');
          if (action === 'create') input.objective = interaction.fields.getTextInputValue('objective');
        }
        await bridge.goalAction(channelId, interaction.user.id, threadId, version, action, { ...input, interactionId: interaction.id },
          newGoalReply ? { id: interaction.id, edit: reply } : undefined);
      });
    } catch (error) {
      if (!newGoalReply) throw error;
      await reply(card(compactError(error), { title: 'Session goal', tone: 'warning' }));
      return;
    }
    await bridge.flush();
    if (privateSource && !newGoalReply) {
      if (action !== 'refresh') await interaction.deleteReply();
      else {
        const binding = this.store.byChannel(channelId)!;
        await reply(goalCard(binding, this.store.goalCard(binding.threadId)!));
      }
    }
  });
  async createThread(thread: ThreadDescriptor, replacingChannelId?: string): Promise<string> {
    if (this.sessionForum) return this.createSessionPost(this.sessionForum, thread, replacingChannelId);
    if (!this.parent) throw new Error('Discord is not ready');
    // Each deleted channel gets its own durable creation attempt. A crash before
    // rebinding can reuse the replacement starter without creating another thread.
    const base = `starter:${thread.id}${replacingChannelId ? `:replacement:${replacingChannelId}` : ''}`;
      for (let attempt = 0; ; attempt++) {
      const key = this.store.getMeta(`${base}:generation`) ?? base;
      let id = this.store.getMeta(key);
      if (id) {
        // Deleting a starter message need not delete its thread. Reuse the
        // surviving thread even if fetching that message would now return 404.
        try { await this.checkThread(id); return id; }
        catch (error) { if (!(error instanceof MissingThreadError) || error.channelId !== id) throw error; }
      }
      if (!id) {
        const starter = await this.parent.send({ ...discordPayload(card(`**Project**\n\`${thread.cwd}\`\n\nOpen the thread below to follow this session or send instructions.`, {
                title: thread.name || basename(thread.cwd),
                subtitle: `Local session · ${hostname()}`,
                tone: 'info'
        }), [], [], this.config.artifacts), nonce: deliveryNonce(key), enforceNonce: true });
        id = starter.id; this.store.setMeta(key, id);
      }
      try {
        const starter = await this.parent.messages.fetch({ message: id, force: true });
        // A message-created thread has the starter's ID; cached flags can outlive it.
        if (starter.hasThread) { await this.checkThread(id); return id; }
        try {
          const nativeId = thread.id.split('/').at(-1)!;
          const created = await starter.startThread({ name: compact(`${thread.name || basename(thread.cwd)} · ${nativeId.slice(0, 8)}`, 100), autoArchiveDuration: 1440 });
          return created.id;
        } catch (error) {
          // The thread may have been created just before a lost response/restart.
          if (typeof error === 'object' && error !== null && 'code' in error && error.code === 160004) {
            await this.checkThread(id); return id;
          }
          throw error;
        }
      } catch (error) {
        if (!discordNotFound(error, 10008) && !(error instanceof MissingThreadError && error.channelId === id)) throw error;
        // A new nonce is needed even if the saved starter was deleted immediately.
        this.store.setMeta(`${base}:generation`, `${base}:after:${id}`);
        if (attempt >= 1) throw error;
      }
    }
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
      message: discordPayload(card(`**Project**\n\`${thread.cwd}\`\n\nSend instructions in this post to reach the session.`, {
        title: thread.name || basename(thread.cwd), subtitle: `Local session · ${hostname()}`, tone: 'info'
      }), [], [], this.config.artifacts),
    });
    this.store.setMeta(key, post.id);
    return post.id;
  }
  /**
   * The cutover from session threads, run once after startup recovery when `sessionForumId` is set: each linked session's
   * thread in `channelId` is replaced by a post in the session forum, which carries over its cards, goal and pending
   * approvals. The old thread points to the post and is locked.
   */
  moveSessions(): Promise<string> {
    const bridge = this.bridge, forum = this.sessionForum;
    if (!forum || !bridge) return Promise.resolve('No session forum is configured.');
    return bridge.serial(() => this.moveInto(forum, bridge));
  }
  private async moveInto(forum: ForumChannel, bridge: Bridge): Promise<string> {
    let moved = 0, failed = 0;
    for (const binding of this.store.bindings()) {
      if (binding.parentThreadId || !bridge.eligible(binding)) continue;
      try {
        // Sessions already in a post, and threads Discord no longer has, are left as they are.
        const old = threadIn(await this.client.channels.fetch(binding.channelId, { force: true }).catch(() => null), this.config.channelId);
        if (!old) continue;
        const post = await this.createSessionPost(forum, { id: binding.threadId, name: binding.label, cwd: binding.cwd }, binding.channelId);
        this.store.replaceChannel(binding.channelId, post);
        await old.send({ content: `This session moved to <#${post}>. Send instructions there.`, allowedMentions: { parse: [] } });
        await old.edit({ archived: true, locked: true });
        moved++;
      } catch (error) {
        failed++;
        console.error(`Moving session ${binding.threadId}: ${String(error)}`);
      }
    }
    void bridge.flush();
    const result = `Moved ${moved} session${moved === 1 ? '' : 's'} into <#${forum.id}>.` + (failed ? ` ${failed} could not move; see the bridge log.` : '');
    if (moved || failed) console.log(result);
    return result;
  }
  async checkThread(channelId: string): Promise<void> { await this.channel(channelId, false, true); }
  /** A linked session lives in a thread of `channelId` or a post of `sessionForumId`; other parents are named explicitly. */
  private async channel(id: string, activate = true, force = false, parentId?: string): Promise<ThreadChannel> {
    let channel;
    try {
      const fetched = await this.client.channels.fetch(id, { force });
      channel = parentId ? threadIn(fetched, parentId) : threadIn(fetched, this.config.channelId) ?? threadIn(fetched, this.config.sessionForumId);
    }
    catch (error) {
      if (discordNotFound(error, 10003)) throw new MissingThreadError(id);
      throw error;
    }
    if (channel?.guildId !== this.config.guildId) throw new Error('Linked Discord thread is unavailable or outside the configured channel');
    if (activate && channel.archived && !channel.locked) await channel.setArchived(false);
    return channel;
  }
  private async runSessionAccess(member: string, id: string, mode:'read'|'write'='read') {
    if (!/^\d{1,20}$/.test(id) || id === this.config.channelId || id === this.config.sessionForumId) return false;
    return !!(await discordThreadAccess(this.client, this.config, this.config.channelId, ChannelType.GuildText, member, id, mode)) ||
      !!(this.config.sessionForumId &&
        await discordThreadAccess(this.client, this.config, this.config.sessionForumId, ChannelType.GuildForum, member, id, mode));
  }
  private async deliveryChannel(id: string, delivery: Delivery): Promise<ThreadChannel> {
    if (delivery.swarmRun) {
      if (delivery.swarmRun.forum !== this.config.boardForumId || !this.swarm)
        throw new InactiveBoardPost('Run post unavailable.');
    let channel: ThreadChannel;
      try {
        channel = await this.channel(id, false, true, delivery.swarmRun.forum);
      } catch (error) {
        if (error instanceof MissingThreadError) throw new InactiveBoardPost('Run post unavailable.');
        throw error;
      }
      if (!(await this.swarm.runs.canPublish(delivery.swarmRun.id, id)))
        throw new InactiveBoardPost('Run post unavailable.');
      return channel;
    }
    const task = delivery.boardTask;
    if (!task) return this.channel(id);
    if (task.forum !== this.config.boardForumId || this.board?.inThread(id)?.id !== task.id)
      throw new InactiveBoardPost('This task post is outside the configured board');
    let channel: ThreadChannel;
    try { channel = await this.channel(id, !replyReceipts.some(([source]) => task[source]), true, task.forum); }
    catch (error) {
      if (!(error instanceof MissingThreadError)) throw error;
      if (!this.board.sourceFenced()) this.board.unlink(id);
      throw new InactiveBoardPost('The linked task post was deleted');
    }
    const forum = channel.parent ?? await this.client.channels.fetch(task.forum);
    if (forum?.type !== ChannelType.GuildForum || forum.guildId !== this.config.guildId) throw new InactiveBoardPost('The configured board forum is unavailable');
    if (this.board?.inThread(id)?.id !== task.id) throw new InactiveBoardPost('This task post was detached');
    const author = task.contributor ?? task.audit;
    if (author) {
      const {member,recordAfter} = author;
      const allowed = this.config.allowedUserIds.includes(member) && await this.board.postAccess(member,id,'write');
      const current = this.board.inThread(id);
      if (
        !allowed ||
        current?.id !== task.id ||
        current.recordAfter !== recordAfter ||
        (task.contributor?.correction?.ticket &&
          (this.board.writerHandoff()?.state !== 'native' ||
            this.board.writerHandoff()?.ticket !== task.contributor.correction.ticket))
      )
        throw new InactiveBoardPost('The reply author or original task post is unavailable.');
    }
    if (
      task.managedReply &&
      (this.board.inThread(id)?.recordAfter !== task.managedReply.recordAfter ||
        !(await this.board.canDeliverManagedReply(task.id, task.managedReply.marker)))
    )
      throw new InactiveBoardPost('The native reply no longer has its original post.');
    if (
      task.decision &&
      !(await this.board.decisions.canDeliver(task.decision.owner, task.decision.id, id, task.replyTo))
    )
      throw new InactiveBoardPost('Decision delivery is unavailable for this owner, grant or message');
    if (task.plan && (!await this.board.postAccess(task.plan.owner,id,'write') ||
        this.board.tasks.inThread(id)?.recordAfter !== task.plan.recordAfter))
      throw new InactiveBoardPost('The plan author or original post is unavailable');
    if (
      task.assigned &&
      !(await this.board.assigned.canDeliver(
        task.assigned.actor,
        task.id,
        task.assigned.scope,
        task.assigned.recordAfter
      ))
    )
      throw new InactiveBoardPost('The assigned worker or its original post is unavailable');
    if (task.publication && !currentPublication(this.board, {task:task.id, post:id, boundary:task.publication.recordAfter, adoption:task.publication.adoption}))
      throw new InactiveBoardPost('The original native publication audience is unavailable');
    if (task.entry !== undefined) return channel;
    const statuses = forum.availableTags.filter(tag => taskStates.some(state => state === tag.name.toLowerCase()));
    const desired = statuses.find(tag => tag.name.toLowerCase() === task.state);
    const tags = channel.appliedTags.filter(id => !statuses.some(tag => tag.id === id));
    if (desired && tags.length < 5) tags.push(desired.id);
    if (tags.length !== channel.appliedTags.length || tags.some(id => !channel.appliedTags.includes(id))) await channel.setAppliedTags(tags);
    return channel;
  }
  private prepareMessage(delivery: Delivery, retained: UploadedFile[] = []) {
    const uploads = artifactUploads(this.store, delivery, retained);
    return prepareDiscordPayload(uploads.delivery, uploads.files, retained, this.config.artifacts);
  }
  private fileReceipt(channelId: string, { message, plan, approvalReview, retryAttachments }:
    { message: Message; plan: DiscordPayload } & DeliveryReceipt): DeliveryReceipt {
    const uploaded: UploadedFile[] = [];
    const available = messageFiles(message), expected = plan.files;
    for (const file of expected) {
      const attachment = available.find(a => a.name === file.name);
      if (attachment) uploaded.push({ name: file.name, hash: file.hash, id: attachment.id });
    }
    if (uploaded.length !== expected.length || uploaded.length !== available.length) {
      return { retryAttachments: true, approvalReview: approvalReview && { ...approvalReview, state: 'unavailable' } };
    }
    this.store.setMeta(attachmentReceiptKey(channelId, message.id, plan.source), JSON.stringify(uploaded));
    return { approvalReview, ...(retryAttachments ? { retryAttachments: true } : {}) };
  }
  private async inboxNotice(owner: string, forum: string, marker: string, retry: boolean, allowed: () => Promise<boolean>) {
    try {
      const channel = await this.client.users.createDM(owner);
      if (channel.recipientId !== owner) throw new Error('The private notification recipient could not be verified.');
      if (retry) {
        const existing = await this.recoverReceipt(channel, { marker }, channel.id);
        if (existing) return existing;
      }
      if (!await allowed()) return null;
      const delivery = card('Open [the task forum](https://discord.com/channels/'+this.config.guildId+'/'+forum+') and use `/diswarm board inbox` to see your unread questions.',
        { title:'Board Inbox',footer:'Inbox notice · '+marker });
      const receipt = await channel.send({ ...prepareDiscordPayload(delivery).payload,nonce:marker,enforceNonce:true });
      return receipt.id;
    } catch (error) {
      if ((error as { code?: number })?.code === 50007) throw new InboxDMUnavailable('Discord declined the private notification');
      throw error;
    }
  }
  private async recoverReceipt(
    channel: ThreadChannel | DMChannel,
    receipt: ReceiptFooter,
    boundary: string,
    replyTo?: string
  ) {
    const author = await discordBotId(this.client);
    let before: string | undefined;
    for (;;) {
      const page = await channel.messages.fetch({ before,limit:100,cache:false });
      let oldest: string | undefined;
      for (const msg of page.values()) {
        if (!oldest || BigInt(msg.id) < BigInt(oldest)) oldest = msg.id;
        if (BigInt(msg.id) <= BigInt(boundary) || msg.author.id !== author || msg.reference?.messageId !== replyTo) continue;
        if (hasReceiptFooter(msg, receipt)) return msg.id;
      }
      if (page.size < 100 || !oldest || BigInt(oldest) <= BigInt(boundary)) return;
      if (before && BigInt(oldest) >= BigInt(before)) throw new Error('Could not advance the decision receipt lookup.');
      before = oldest;
    }
  }

  private async writeMessage(channel: ThreadChannel, channelId: string, target: MessageWrite, plan: DiscordPayload) {
    const delivery = plan.source;
    const write = () => {
      if (target.kind === 'edit') return channel.messages.edit(target.id, asDiscordEdit(plan));
      const reply = delivery.boardTask?.replyTo ? { messageReference: delivery.boardTask.replyTo, failIfNotExists: true }
        : delivery.replyTo ? { messageReference: delivery.replyTo, failIfNotExists: false } : undefined;
      return channel.send({ ...plan.payload, reply, nonce: target.nonce, enforceNonce: true });
    };
    let message: Message, retryAttachments = false;
    try { message = await write(); }
    catch (error) {
      retryAttachments = temporaryUploadFailure(error);
      if ((!uploadRejected(error) && !retryAttachments) || !plan.payload.files.length) throw error;
      console.error(`Discord file upload rejected: ${compact(String(error), 1000)}`);
      plan = prepareDiscordPayload(withoutFiles(delivery, retryAttachments), [], [], this.config.artifacts);
      if (requiresDeliveryCheck(delivery, target.kind)) await this.deliveryChannel(channelId, delivery);
      message = await write();
    }
    return { message, plan, approvalReview: plan.approvalReview, retryAttachments };
  }

  async send(channelId: string, delivery: Delivery, nonce: string, revisedWithoutReceipt = false, unconfirmedSend = false): Promise<string | (DeliveryReceipt & { id: string; needsEdit?: true })> {
    try {
      const channel = await this.deliveryChannel(channelId,delivery);
      const marker = unconfirmedSend && (delivery.swarmRun?.id ??
        replyReceipts.map(([source]) => delivery.boardTask?.[source]?.marker).find(value => value != null));
      if (marker) {
        const boundary = this.board?.inThread(channelId)?.recordAfter;
        if (!boundary) throw new InactiveBoardPost('The original receipt post is unavailable');
        const existing = await this.recoverReceipt(
          channel,
          delivery.swarmRun ? { exact: renderedFooter(marker) } : { marker },
          boundary,
          delivery.boardTask?.replyTo
        );
        if (existing) {
          if (requiresDeliveryCheck(delivery, 'send')) await this.deliveryChannel(channelId, delivery);
          if (!delivery.artifacts?.length && !delivery.file && !revisedWithoutReceipt) return existing;
          if(!delivery.boardTask?.managedReply) this.store.setMeta(`attachments:${channelId}:${existing}`, '[]');
          return { id:existing,needsEdit:true };
        }
        await this.deliveryChannel(channelId,delivery);
      }
      const sent = await this.writeMessage(channel, channelId, { kind: 'send', nonce }, this.prepareMessage(delivery));
      const id = sent.message.id;
      // Discord can return an older revision for this nonce, even with identical
      // filenames. Only a successful edit establishes which bytes it now holds.
      if (revisedWithoutReceipt) {
        this.store.setMeta(`attachments:${channelId}:${id}`, '[]');
        return { id, needsEdit: true };
      }
      // An enforced nonce may return a previous send with different attachments.
      // Record that message's ID so the outbox can reconcile by editing it.
      const receipt = this.fileReceipt(channelId, sent);
      return receipt.approvalReview || receipt.retryAttachments ? { id, ...receipt } : id;
    } catch (error) {
      if (delivery.boardTask?.replyTo && discordNotFound(error, 10008)) throw new InactiveBoardPost('The selected reply target is unavailable');
      if (discordNotFound(error, 10003)) throw new MissingThreadError(channelId);
      throw error;
    }
  }
  private async inspectPublicationEdit(current: Message, plan: DiscordPayload) {
    const { source: delivery, files: wanted, retained } = plan;
    const publication = delivery.boardTask!.publication,
      correction = delivery.boardTask!.contributor?.correction,
      previousFooter = correction?.previousFooter ?? publication?.previousFooter,
      presentation = delivery.card!;
    const author = await discordBotId(this.client);
    const actual = containerText(current.components), footer = actual.at(-1);
    const displayed = (d: Delivery, files: UploadFile[] = []) => containerText(prepareDiscordPayload(d, files, [], this.config.artifacts).payload.components);
    const expected = containerText(plan.payload.components);
    const sameRevision = footer === renderedFooter(presentation.footer!, presentation.tone);
    if (
      current.author.id !== author || (correction && current.id !== correction.message) ||
      current.reference?.messageId !== delivery.boardTask?.replyTo ||
      (!sameRevision &&
        (!previousFooter || footer !== renderedFooter(previousFooter, presentation.tone)))
    )
      throw new InactiveBoardPost('The Discord copy no longer matches the expected publication revision.');
    if (correction && !sameRevision) {
      const task = delivery.boardTask!;
      const old = this.store.db
        .query<{ fact: string }, [string, string, string, number, string, number, number]>(
          `SELECT fact FROM board_events WHERE forum IN (?,?) AND root=? AND seq=? AND actor=?
         AND (seq=? OR json_extract(fact,'$.revises')=?) AND json_extract(fact,'$.type') IN ('message.replied','message.edited')`
        )
        .get(
          task.forum,
          correction.ticket ? historyPartition(task.forum, correction.ticket) : task.forum,
          task.id,
          correction.previous,
          'discord:' + task.contributor!.member,
          task.entry!,
          task.entry!
        );
      if (!old) throw new InactiveBoardPost('The original reply revision is unavailable.');
      const prior = JSON.parse(old.fact) as BoardEntry;
      const before = { ...card(prior.text || 'Attached evidence',{...presentation,footer:previousFooter},'reply.txt'), artifacts:prior.files };
      const files = (prior.files ?? []).map(f=>({...f,data:Buffer.alloc(0)}));
      const visible = messageFiles(current);
      if (actual[0] !== displayed(before,files)[0] ||
          visible.length !== correction.previousFiles.length ||
          !visible.every(f=>correction.previousFiles.some(p=>p.id===f.id && p.name===f.name)))
        throw new InactiveBoardPost('The previous Discord reply or its files changed independently.');
    } else if (!sameRevision) {
      if (!publication?.revision) throw new InactiveBoardPost('The previous Discord revision is unavailable.');
      const old = this.store.db
        .query<
          { before_copy: string },
          [string, string, string, number]
        >('SELECT before_copy FROM board_native_copy_edits WHERE forum=? AND origin=? AND native=? AND revision<=? AND before_copy IS NOT NULL ORDER BY revision DESC LIMIT 1')
        .get(delivery.boardTask!.forum, publication.origin, publication.native, publication.revision);
      if (!old) throw new InactiveBoardPost('The previous Discord revision is unavailable.');
      const before: Delivery = JSON.parse(old.before_copy).delivery;
      if (before.card?.footer !== publication.previousFooter || actual[0] !== displayed(before)[0])
        throw new InactiveBoardPost('The previous Discord text changed independently.');
    } else if (actual[0] !== expected[0] && actual[0] !== displayed(withoutFiles(delivery, true))[0]) {
      throw new InactiveBoardPost('The published Discord text changed independently.');
    }
    if (!isDeepStrictEqual(expected, actual)) return;
    const visible = messageFiles(current);
    if (visible.length !== wanted.length || delivery.artifacts?.some(a => !wanted.some(f => sameNamedFile(f, a)))) return;
    for (const file of wanted) {
      const seen = visible.find((f) => f.name === file.name);
      if (!seen) return;
      if (retained.some((f) => sameNamedFile(f, file) && f.id === seen.id)) continue;
      const url = seen.url && discordMediaURL(seen.url);
      if (!url || !new URL(url).pathname.startsWith('/attachments/' + current.channelId + '/' + seen.id + '/')) return;
      const bytes=await downloadBoardAttachment({name:file.name,url,size:file.size,contentType:null},file.size);
      if(bytes.length!==file.size || sha256Hex(bytes)!==file.hash)return;
    }
    return this.fileReceipt(current.channelId, { plan, message: current });
  }
  async edit(channelId: string, id: string, delivery: Delivery): Promise<DeliveryReceipt> {
    try {
      const channel = await this.deliveryChannel(channelId,delivery);
      if (delivery.interactionReceipt) {
        await this.unconfirmedSteerEdits.get(id)?.catch(() => {});
        await channel.messages.edit(id, discordEditPayload(turnControlCard(delivery.content, 'success')));
        return {};
      }
      const previous = delivery.boardTask?.contributor?.correction;
      let retained: UploadedFile[] = JSON.parse(
        this.store.getMeta(attachmentReceiptKey(channelId, id, delivery)) ??
          JSON.stringify(previous?.previousFiles ?? [])
      );
      let current:Message|undefined;
      const verifyCopy = delivery.boardTask?.audit || delivery.boardTask?.contributor?.correction || delivery.boardTask?.publication || delivery.boardTask?.managedReply;
      if (retained.length || verifyCopy || delivery.swarmRun) {
        current = await channel.messages.fetch({ message: id, force: true });
        const available = messageFiles(current);
        retained = retained.filter(r => available.some(a => a.id === r.id && a.name === r.name));
      }
      if (delivery.swarmRun && current) {
        const author = await discordBotId(this.client);
        if (current.id !== id || current.author.id !== author || !hasReceiptFooter(current, { exact: renderedFooter(delivery.swarmRun.id) }))
          throw new InactiveBoardPost('The Discord message no longer identifies this run.');
        await this.deliveryChannel(channelId,delivery);
      }
      const plan = this.prepareMessage(delivery, retained);
      if (verifyCopy && current) {
        const settled=await this.inspectPublicationEdit(current, plan);
        await this.deliveryChannel(channelId,delivery);
        if (settled) return settled;
      }
      const edited = await this.writeMessage(channel, channelId, { kind: 'edit', id }, plan);
      return this.fileReceipt(channelId, edited);
    } catch (error) {
      if (discordNotFound(error, 10003)) throw new MissingThreadError(channelId);
      if (discordNotFound(error, 10008)) throw new MissingMessageError(channelId, id);
      throw error;
    }
  }
  private quiet?: Promise<void>;
  /** Stop taking input and finish what is in flight. Discord stays connected, so the bridge can still post what its sessions say on stopping. */
  quiesce(): Promise<void> {
    return this.quiet ??= (async () => {
      this.approvalReviews.close();
      this.closed = true; clearInterval(this.inboxTimer);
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
