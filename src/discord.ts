import { sha256Hex } from './digest.js';
import { interactProfile } from './discord-profiles.js';
import { enrollmentCommand, interactEnrollment } from './discord-enrollment.js';
import { guestCommand, interactGuests } from './discord-guests.js';
import { memberAccessCommand, interactMemberAccess } from './discord-member-access.js';
import { agentAccessCommand, interactAgentAccess, autocompleteAgentAccess } from './discord-agent-access.js';
import { discordDirectoryNames } from './discord-directory.js';
import { autocompleteSpaceRecipient } from './discord-mention-picker.js';
import { factoryCommands, interactFactory, interactIssueControl, interactWorkflowRetry } from './discord-factory.js';
import { runCommands, interactRun, autocompleteRun } from './discord-runs.js';
import { discordPlanPublisher } from './discord-plan-post.js';
import { attachmentReceiptKey } from './board-publication.js';
import { historyPartition } from './board-managed-history.js';
import { interactTaskReply } from './discord-task-reply.js';
import { interactCorrection } from './discord-reply-corrections.js';
import { isDeepStrictEqual } from 'node:util';
import { currentPublication } from './board-publication.js';
import { ActionRowBuilder, ApplicationCommandType, ChannelType, Client, ComponentType,
  Events, GatewayDispatchEvents, GatewayIntentBits, MessageFlags, ModalBuilder, Partials, PermissionFlagsBits, Routes, type APIUser, type DMChannel, SlashCommandBuilder, TextInputBuilder,
  TextInputStyle, type APIMessageComponent, type APIUnfurledMediaItem,
  type ButtonInteraction, type ChatInputCommandInteraction, type Interaction, type Message, type ModalSubmitInteraction, type TextChannel, type ThreadChannel } from 'discord.js';
import { basename } from 'node:path';
import { hostname } from 'node:os';
import { defaultArtifacts, type Config } from './config.js';
import type { Bridge } from './bridge.js';
import { InboxDMUnavailable } from './board-notices.js';
import { decisionCommands, discordDecisionAccess, discordThreadAccess, interactDecisions } from './discord-decisions.js';
import { taskBrowserCommands, interactTaskBrowser, interactTaskHistory, discordLabelPairs } from './discord-task-browser.js';
import { labelEdits, planLabels } from './board-labels.js';
import { interactAssignment } from './discord-assignments.js';
import { interactPlan } from './discord-plans.js';
import { interactSpaces,spaceCommand } from './discord-spaces.js';
import { directMessageCommand,interactDirectMessages } from './discord-direct-messages.js';
import { agentChatCommand,interactAgentChat } from './discord-agent-chat.js';
import { interactPresence } from './discord-presence.js';
import { activityCommand, interactActivity } from './discord-activity.js';
import { boardSearchCommand, interactSearch } from './discord-search.js';
import { interactOperations } from './discord-operations.js';
import { interactNotes } from './discord-notes.js';
import { hasRecoveredMemberFiles } from './board-recovered-files.js';
import { BoardService } from './board-service.js';
import { taskStates, type BoardEntry } from './board.js';
import { DiscordBoardReactions, discordReactionSnapshot } from './discord-reactions.js';
import { BoardInbox } from './board-inbox.js';
import { Swarm } from './swarm.js';
import { card, compact, deliveryNonce, inline } from './render.js';
import { approvalControls } from './approvals.js';
import { DiscordApprovalReviews } from './discord-approval-review.js';
import { renderedFooter, deliveryFiles, discordPayload, discordEditPayload, prepareDiscordPayload, prepareDiscordEditPayload } from './components.js';
import { goalCard, parseGoalControl } from './goals.js';
import { modelPickerPayload, parseModelControl } from './models.js';
import { InputCapacityError, Store, type SteerStatus } from './store.js';
import { type IncomingMedia, type InputAttachment, downloadBoardAttachment, discordMediaURL, MediaRetryError, prepareIncomingMedia } from './inbound-media.js';
import { InboundMediaCache } from './inbound-cache.js';
import { discordNotFound, InactiveBoardPost, MissingMessageError, MissingThreadError, temporaryUploadFailure, uploadRejected } from './chat.js';
import { artifactUploads } from './artifacts.js';
import { rejectedReviewNotice, retryingReviewNotice, withoutGeneratedFile } from './uploads.js';
import type { Binding, ChatPort, Delivery, DeliveryReceipt, Packet, ThreadDescriptor, UploadedFile, UploadFile } from './types.js';

const mediaRetryWindowMs = 2 * 60_000;
interface InboxSource { userId: string; name: string; content: string; attachments: [string, InputAttachment][] }

function turnControlCard(content: string, tone: 'success' | 'warning'): Delivery {
  return card(content, { title: 'Diswarm', hideHeader: true, tone });
}

const withoutFiles = (delivery: Delivery, retrying: boolean): Delivery => ({ ...withoutGeneratedFile(delivery), artifacts: undefined,
  artifactNotes: [...delivery.artifactNotes ?? [], ...(delivery.file?.requiredForActions
    ? [retrying ? retryingReviewNotice : rejectedReviewNotice]
    : [retrying ? 'Attachments are temporarily unavailable. Diswarm is retrying automatically; you do not need to do anything.'
      : 'Discord rejected the file upload; the text reply is shown here.',
      ...(!retrying && delivery.file ? ['The full text attachment could not be delivered.'] : [])])] });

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
    let timer: ReturnType<typeof setTimeout>;
    let onReady: () => void;
    let onError: (error: Error) => void;
    let onDisconnect: (event: { code: number }) => void;
    const ready = new Promise<void>((resolve, reject) => {
      onReady = resolve;
      onError = reject;
      onDisconnect = event => {
        if (event.code === 4014) reject(new Error('Enable Message Content Intent in the Discord Developer Portal bot settings, then restart Diswarm'));
        else if (event.code === 4004) reject(new Error('Discord rejected the bot token'));
        else if (event.code === 4013) reject(new Error('Discord rejected the requested Gateway intents'));
      };
      timer = setTimeout(() => reject(new Error('Discord Gateway connection timed out')), 30_000);
      this.client.once(Events.ClientReady, onReady);
      this.client.once(Events.Error, onError);
      this.client.on(Events.ShardDisconnect, onDisconnect);
    });
    try { await Promise.all([this.client.login(token), ready]); }
    finally {
      clearTimeout(timer!);
      this.client.off(Events.ClientReady, onReady!);
      this.client.off(Events.Error, onError!);
      this.client.off(Events.ShardDisconnect, onDisconnect!);
    }
    const channel = await this.client.channels.fetch(this.config.channelId);
    if (channel?.type !== ChannelType.GuildText || channel.guildId !== this.config.guildId) throw new Error('channelId must identify a text channel in the configured guild');
    this.parent = channel;
    const command = new SlashCommandBuilder().setName('diswarm').setDescription('Manage coding agent sessions and swarms')
      .addSubcommand(c => c.setName('sessions').setDescription('Find or link a session')
        .addStringOption(o => o.setName('link').setDescription('Session ID to link')))
      .addSubcommand(c => c.setName('steer').setDescription('Guide the active turn').addStringOption(o => o.setName('message').setDescription('Instructions').setRequired(true)))
      .addSubcommand(c => c.setName('stop').setDescription('Interrupt this turn'))
      .addSubcommand(c => c.setName('usage').setDescription('Check allowance and session tokens'))
      .addSubcommand(c => c.setName('model').setDescription('Choose model and effort'))
      .addSubcommand(c => c.setName('goal').setDescription('Show the session goal here'))
      .addSubcommand(c => c.setName('mode').setDescription('Approval mode')
        .addStringOption(o => o.setName('mode').setDescription('Mode').setRequired(true).addChoices(
          { name: 'Default', value: 'default' }, { name: 'Accept edits', value: 'acceptEdits' },
          { name: 'Plan', value: 'plan' }, { name: 'Don’t ask', value: 'dontAsk' }, { name: 'Bypass', value: 'bypassPermissions' })))
      .addSubcommand(c => c.setName('status').setDescription('Show bridge status'));
    if (this.config.boardForumId) command.addSubcommandGroup(g => taskBrowserCommands(g.setName('task').setDescription('Manage tasks')
      .addSubcommand(c => c.setName('create').setDescription('Create a task and share future replies and files with workers')
        .addStringOption(o => o.setName('text').setDescription('Instructions (default: post title)').setMaxLength(2000))
        .addStringOption(o => o.setName('needs').setDescription('Space-separated prerequisite IDs'))
        .addStringOption(o => o.setName('for').setDescription('Your agent ID or me'))
        .addStringOption(o => o.setName('labels').setDescription('Comma-separated key=value labels'))
        .addBooleanOption(o => o.setName('claim').setDescription('Claim as yourself'))),this.config.boardNotes!==false
      )
      .addSubcommand(c => c.setName('assign').setDescription('Assign to yourself, your agent or the pool'))
      .addSubcommand(c => c.setName('needs').setDescription('Edit task prerequisites'))
      .addSubcommand(c => c.setName('plan').setDescription('Preview a task plan')
        .addAttachmentOption(o => o.setName('file').setDescription('JSON tasks and dependencies').setRequired(true))
        .addStringOption(o => o.setName('key').setDescription('Key to resume a preview or import')))
      .addSubcommand(c => c.setName('plan-status').setDescription('Read this post’s plan receipt')
        .addStringOption(o => o.setName('key').setDescription('Plan key').setRequired(true))
        .addIntegerOption(o => o.setName('position').setDescription('Task position in plan').setMinValue(1)))
      .addSubcommand(c => c.setName('link').setDescription('Link a task and share future replies and files with workers')
        .addStringOption(o => o.setName('id').setDescription('Board task ID').setRequired(true))));
    if (this.config.boardForumId) {
      if (
        this.config.swarm ||
        this.store.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='board_runs'").get()
      )
        command.addSubcommandGroup(g => runCommands(g,this.config.swarm?.pullRequests));
      if(this.config.factory)command.addSubcommandGroup(factoryCommands());
      const group=agentChatCommand(activityCommand(boardSearchCommand(decisionCommands())));
      agentAccessCommand(group);
      enrollmentCommand(group);
      if(this.config.boardOperatorUserIds?.length)memberAccessCommand(group);
      if (this.config.boardSpaces) {spaceCommand(group);guestCommand(group);}
      if (this.config.boardDirectMessages) directMessageCommand(group);
      if ((this.config.artifacts ?? defaultArtifacts).enabled && hasRecoveredMemberFiles(this.store.db,this.config.boardForumId))
        group.addSubcommand(c=>c.setName('recovered-file').setDescription('Privately download your recovered upload')
          .addStringOption(o=>o.setName('origin').setDescription('Origin from recovery receipt').setRequired(true))
          .addStringOption(o=>o.setName('upload').setDescription('Original upload ID').setRequired(true)));
      if (this.config.boardOperatorUserIds?.length) group.addSubcommand(c=>c.setName('operations').setDescription('Inspect work, drain claims or reopen the Board'));
      command.addSubcommandGroup(group);
    }
    // Upsert our command by name; do not overwrite other commands on the application.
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
    if (this.config.swarm || this.store.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='board_workers'").get())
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
      if (this.board && channel.parentId === this.config.boardForumId) {
        if (!this.board.sourceFenced()) this.board.unlink(channel.id);
        return;
      }
      if (channel.parentId !== this.config.channelId) return;
      void bridge.serial(() => bridge.recoverChannel(channel.id)).catch(error => console.error(`Discord thread recovery: ${error}`));
    });
    const publishFactory = () => {
      if (!this.closed) void this.deliverFactoryPosts().catch(error => console.error('Factory forum posts:',error));
      if (!this.closed) void this.board?.factory?.replies.reconcile().catch(error => console.error('Factory reply receipts:',error));
    };
    publishFactory();
    void this.catchUp();
    this.inboxTimer = setInterval(() => {
      publishFactory();
      void this.catchUp();
      void this.deliverNativeCards().catch(error => console.error('Native task card:', error));
      void this.boardInbox?.checkHandoff().catch(error => console.error('Board writer recovery:', error));
    }, 30_000);
  }
  catchUp(): Promise<void> {
    if (this.recovery) return this.recovery;
    if (this.closed || !this.bridge) return Promise.resolve();
    this.recovery = this.recoverInbox().finally(() => { this.recovery = undefined; });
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
    if (this.boardInbox && msg.channel?.isThread() && msg.channel.parentId === this.config.boardForumId) return this.boardInbox.receive(msg);
    const binding = this.store.byChannel(msg.channelId);
    if (!binding || !this.permitsInput(binding, msg.author.id) || !this.bridge.eligible(binding)) return Promise.resolve();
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
    const existing = this.incoming.get(id);
        if (existing) return existing;
    const prior = this.threadInputs.get(threadId);
    const running = prior ? prior.catch(() => {}).then(work) : work();
    const pending = running
      .then(() => {})
      .finally(() => {
        this.incoming.delete(id);
        if (this.threadInputs.get(threadId) === pending) this.threadInputs.delete(threadId);
      });
    this.incoming.set(id, pending);
    this.threadInputs.set(threadId, pending);
    return pending;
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
  private async interact(interaction: Interaction): Promise<void> {
    if (this.closed) return;
    if (interaction.isAutocomplete?.()) {
      if (['board','task','run','factory'].includes(interaction.options.getSubcommandGroup(false)??'') && this.board?.memberAccess.status(interaction.user.id).suspended) return interaction.respond([]);
      if(interaction.options.getSubcommandGroup(false)==='board' && interaction.options.getSubcommand()==='agent-access') return autocompleteAgentAccess(interaction,this.board,this.config.guildId);
      if(interaction.options.getSubcommandGroup(false)==='board' && interaction.options.getSubcommand()==='space')
        return autocompleteSpaceRecipient(interaction,this.board,this.config);
      return autocompleteRun(interaction, this.swarm?.runs, this.config);
    }
    if (!interaction.isChatInputCommand() && !interaction.isButton() && !interaction.isModalSubmit() && !interaction.isStringSelectMenu?.()) return;
    if (interaction.isChatInputCommand() && !['diswarm', 'codex'].includes(interaction.commandName)) return;
    if (!interaction.isChatInputCommand() && !interaction.customId.startsWith('dx:')) return;
    if (interaction.guildId !== this.config.guildId || !this.config.allowedUserIds.includes(interaction.user.id)) {
      await interaction.reply({ content: 'You are not configured to control this bot.', flags: MessageFlags.Ephemeral }); return;
    }
    if (!interaction.isChatInputCommand() && interaction.customId.startsWith('dx:review:') && (interaction.isButton() || interaction.isModalSubmit()))
      return this.approvalReviews.interact(this.bridge!, interaction);
    const boardAction=interaction.isChatInputCommand()
      ? ['board','task','run','factory'].includes(interaction.options.getSubcommandGroup?.(false)??'')
      : /^dx:(?:guest|member-access|agent-access|act|assign|board|browse|chat|correction|dm|factory|history|inbox|notes|ops|plan|presence|reply|run|search|space):/.test(interaction.customId);
    if(boardAction && this.board) {
      const access=this.board.memberAccess.status(interaction.user.id);
      const stalePrivateControl=access.version>0 && !interaction.isChatInputCommand() &&
        interaction.message?.flags?.has(MessageFlags.Ephemeral) && interaction.message.createdTimestamp<=access.at;
      if(access.suspended || stalePrivateControl) {
        await interaction.reply({content:access.suspended?'Your access to this Board is suspended.':'Your Board access changed. Reopen this private control.',flags:MessageFlags.Ephemeral});return;
      }
    }
    const channelId = interaction.channelId!;
    if (interaction.isChatInputCommand()) {
      if (interaction.options.getSubcommandGroup?.(false) === 'factory') {
        if (interaction.options.getSubcommand() === 'retry-ci')
          return interactWorkflowRetry(interaction, this.board?.factory, this.config.boardForumId, this.swarm?.followups);
        return interactFactory(interaction, this.board?.factory, this.config.boardForumId, this.swarm);
      }
    } else if ((interaction.isButton() || interaction.isModalSubmit()) && /^dx:factory:(?:retryci|withdrawci|cireason):/.test(interaction.customId)) {
      return interactWorkflowRetry(interaction, this.board?.factory, this.config.boardForumId, this.swarm?.followups);
    } else if ((interaction.isButton() || interaction.isModalSubmit()) && interaction.customId.startsWith('dx:factory:openissue:')) {
      return interactIssueControl(interaction, this.board?.factory, this.config.boardForumId, this.swarm);
    } else if (interaction.isButton() && interaction.customId.startsWith('dx:factory:')) {
      return interactFactory(interaction, this.board?.factory, this.config.boardForumId, this.swarm);
    }
    if (
      (interaction.isChatInputCommand() && interaction.options.getSubcommandGroup?.(false) === 'run') ||
      (!interaction.isChatInputCommand() && interaction.customId.startsWith('dx:run:'))
    )
      return interactRun(interaction, this.swarm?.runs, this.config, (member, id, mode) => this.runSessionAccess(member, id, mode));
    if (this.board?.transferred()) {
      const unavailable = interaction.isChatInputCommand()
        ? (interaction.options.getSubcommandGroup?.(false) === 'task' && !['history','create','assign','reply'].includes(interaction.options.getSubcommand())) ||
          (interaction.options.getSubcommandGroup?.(false) === 'board' && !['operations','guest','space','chat','dm','agent-access','member-access','rotate'].includes(interaction.options.getSubcommand()))
        : (/^dx:(?:inbox|act|search|notes|browse|plan):/.test(interaction.customId) && !interaction.customId.startsWith('dx:inbox:'+this.board.tasks.forum+':'+interaction.user.id+':activate:')) ||
          (interaction.customId.startsWith('dx:board:') && !/^dx:board:(?:claim|renew|release|complete|fail|cancel|reopen|launch|pair|review|unblock):/.test(interaction.customId));
      if (unavailable) {
        await interaction.reply({ content: 'This task control is unavailable during the writer transfer.', flags: MessageFlags.Ephemeral });
        return;
      }
    }
    if (interaction.isChatInputCommand()) {
      if (interaction.options.getSubcommandGroup?.(false) === 'board') {
        if (interaction.options.getSubcommand()==='recovered-file') {
          await interaction.deferReply({flags:MessageFlags.Ephemeral});
          const forum = this.config.boardForumId, artifacts=this.config.artifacts ?? defaultArtifacts;
          if (!this.board || !forum || !artifacts.enabled ||
              (channelId!==forum && !(interaction.channel?.isThread() && interaction.channel.parentId===forum)))
            return void await interaction.editReply('Open the task forum to download a recovered file.');
          try {
            const file=await this.board.recoveredFile(interaction.options.getString('origin',true),interaction.options.getString('upload',true),{member:interaction.user.id});
            if(file.bytes.length>artifacts.maxFileBytes) throw new Error('File exceeds the configured Discord limit.');
            await interaction.editReply({files:[{name:file.name,attachment:file.bytes}],allowedMentions:{parse:[]}});
          } catch {
            await interaction.editReply('Recovered file unavailable.');
          }
          return;
        }
        if (interaction.options.getSubcommand()==='guest') return interactGuests(interaction,this.board);
        if (interaction.options.getSubcommand()==='space') return interactSpaces(interaction,this.board,this.config);
        if (interaction.options.getSubcommand()==='dm') return interactDirectMessages(interaction,this.board);
        if (interaction.options.getSubcommand()==='chat') return interactAgentChat(interaction,this.board);
        if (interaction.options.getSubcommand()==='member-access')return interactMemberAccess(interaction,this.board);
        if (interaction.options.getSubcommand()==='invitations') return interactEnrollment(interaction,this.board);
        if (interaction.options.getSubcommand()==='agent-access') return interactAgentAccess(interaction,this.board);
        if (interaction.options.getSubcommand()==='presence') return interactPresence(interaction,this.board);
        if (interaction.options.getSubcommand()==='activity') return interactActivity(interaction,this.board);
        if (['search','directory'].includes(interaction.options.getSubcommand())) return interactSearch(interaction,this.board);
        if (interaction.options.getSubcommand()==='operations') return interactOperations(interaction,this.board,this.config);
        return interactDecisions(interaction,this.board?.decisions,this.config.boardForumId);
      }
      if (interaction.options.getSubcommandGroup?.(false) === 'task') {
        if (interaction.options.getSubcommand()==='reply') return interactTaskReply(interaction,this.board,this.config.boardForumId);
        if (interaction.options.getSubcommand()==='history') return interactTaskHistory(interaction,this.board,this.config.boardForumId);
        if (interaction.options.getSubcommand()==='notes') return interactNotes(interaction,this.board,this.config.boardForumId);
        if (['list','labels','reactions'].includes(interaction.options.getSubcommand())) return interactTaskBrowser(interaction,this.board,this.config.boardForumId,this.boardInbox?.reactions);
        if (interaction.options.getSubcommand() === 'assign') return interactAssignment(interaction,this.board,this.config);
        if (['plan','plan-status','needs'].includes(interaction.options.getSubcommand()))
          return interactPlan(interaction,this.board,this.config.guildId,this.config.boardForumId);
        return this.interactBoard(interaction);
      }
    } else if (interaction.isButton() && interaction.customId.startsWith('dx:history:')) return interactTaskHistory(interaction,this.board,this.config.boardForumId);
    else if ((interaction.isButton() || interaction.isModalSubmit()) && interaction.customId.startsWith('dx:reply:')) return interactTaskReply(interaction,this.board,this.config.boardForumId);
    else if ((interaction.isButton() || interaction.isModalSubmit()) && interaction.customId.startsWith('dx:correction:')) return interactCorrection(interaction,this.board,this.config.boardForumId);
    else if (interaction.customId.startsWith('dx:presence:') && (interaction.isButton() || interaction.isStringSelectMenu?.())) return interactPresence(interaction,this.board);
    else if (interaction.isButton() && interaction.customId.startsWith('dx:guest:')) return interactGuests(interaction,this.board);
    else if (interaction.isButton() && interaction.customId.startsWith('dx:member-access:')) return interactMemberAccess(interaction,this.board);
    else if (interaction.customId.startsWith('dx:enroll:') && (interaction.isButton() || interaction.isStringSelectMenu())) return interactEnrollment(interaction,this.board);
    else if (interaction.isButton() && interaction.customId.startsWith('dx:agent-access:')) return interactAgentAccess(interaction,this.board);
    else if (interaction.customId.startsWith('dx:inbox:')) return interactDecisions(interaction,this.board?.decisions,this.config.boardForumId);
    else if (interaction.customId.startsWith('dx:space:') && (interaction.isButton()||interaction.isStringSelectMenu?.()||interaction.isModalSubmit())) return interactSpaces(interaction,this.board,this.config);
    else if (interaction.customId.startsWith('dx:dm:') && (interaction.isButton()||interaction.isStringSelectMenu?.()||interaction.isModalSubmit())) return interactDirectMessages(interaction,this.board);
    else if (interaction.customId.startsWith('dx:chat:') && (interaction.isButton()||interaction.isStringSelectMenu?.()||interaction.isModalSubmit())) return interactAgentChat(interaction,this.board);
    else if (interaction.isButton() && interaction.customId.startsWith('dx:act:')) return interactActivity(interaction,this.board);
    else if ((interaction.isButton() || interaction.isModalSubmit?.()) && interaction.customId.startsWith('dx:profile:')) return interactProfile(interaction,this.board);
    else if (interaction.isButton() && interaction.customId.startsWith('dx:search:')) return interactSearch(interaction,this.board);
    else if (interaction.isButton() && interaction.customId.startsWith('dx:ops:')) return interactOperations(interaction,this.board,this.config);
    else if (interaction.customId.startsWith('dx:notes:')) return interactNotes(interaction,this.board,this.config.boardForumId);
    else if (interaction.customId.startsWith('dx:browse:') && (interaction.isButton() || interaction.isModalSubmit()))
      return interactTaskBrowser(interaction,this.board,this.config.boardForumId);
    else if (interaction.customId.startsWith('dx:assign:') && (interaction.isButton() || interaction.isStringSelectMenu?.()))
      return interactAssignment(interaction,this.board,this.config);
    else if (interaction.customId.startsWith('dx:plan:') && (interaction.isButton() || interaction.isModalSubmit()))
          return interactPlan(interaction,this.board,this.config.guildId,this.config.boardForumId);
    else if (interaction.customId.startsWith('dx:board:') && (interaction.isButton() || interaction.isModalSubmit())) return this.interactBoard(interaction);
    if (channelId !== this.config.channelId && !this.store.byChannel(channelId)) {
      await interaction.reply({ content: 'Use the configured Diswarm channel or a linked thread.', flags: MessageFlags.Ephemeral }); return;
    }
    if (interaction.isChatInputCommand()) {
      const sub = interaction.options.getSubcommand();
      if (sub === 'steer' || sub === 'stop') return this.interactTurnControl(interaction, sub);
    }
    try {
      if (interaction.isButton() && interaction.customId.startsWith('dx:cancel-continue:')) {
        const token = interaction.customId.slice('dx:cancel-continue:'.length);
        await interaction.deferUpdate();
        await this.bridge!.serial(async () => this.bridge!.cancelContinuation(channelId, interaction.user.id, token));
        void this.bridge!.flush();
        return;
      }
      if (interaction.isChatInputCommand() ? interaction.options.getSubcommand() === 'model' : interaction.customId.startsWith('dx:model:')) {
        await this.interactModel(interaction); return;
      }
      if (interaction.isStringSelectMenu?.()) return;
      if (interaction.isChatInputCommand() ? interaction.options.getSubcommand() === 'goal' : interaction.customId.startsWith('dx:goal:')) {
        await this.interactGoal(interaction); return;
      }
      if (!interaction.isChatInputCommand() && !this.config.approverUserIds.includes(interaction.user.id)) {
        await interaction.reply({ content: 'You are not configured as an approver', flags: MessageFlags.Ephemeral });
        return;
      }
      if (interaction.isButton() && interaction.customId.endsWith(':answer')) {
        const token = interaction.customId.split(':')[1]!;
        const approval = this.store.approval(token);
        const binding = approval && this.store.binding(approval.threadId);
        if (!approval || !binding || approval.state !== 'pending' || approval.channel !== channelId || binding.channelId !== channelId ||
            !this.bridge!.approvalActive(binding, approval, interaction.user.id)) throw new Error('This prompt is no longer active');
        const p: Packet = JSON.parse(approval.packet);
        if (!approvalControls(approval).includes('answer')) throw new Error('The full input request has not been delivered here. Its prompt card explains the delivery status.');
        const modal = new ModalBuilder().setCustomId(`dx:${token}:answer`).setTitle('Answer the agent');
        for (const [index, q] of p.params!.questions.entries()) {
          modal.addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(new TextInputBuilder()
            .setCustomId(String(index)).setLabel(compact(q.header || q.question, 45))
            .setPlaceholder(compact((q.multiSelect ? 'One or more, comma-separated: ' : '') + ((q.options ?? []).map((o: any) => o.label).join(' / ') || q.question), 100))
            .setStyle(TextInputStyle.Paragraph).setRequired(true).setMaxLength(4000)));
        }
        await interaction.showModal(modal); return;
      }
      if (interaction.isChatInputCommand()) await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      else await interaction.deferUpdate();
      if (this.closed) throw new Error('Diswarm is shutting down. Try this action again after it reconnects.');
      let result = 'Done';
      let delivery: Delivery | undefined;
    const bridge = this.bridge!;
    if (interaction.isChatInputCommand()) {
      const sub = interaction.options.getSubcommand();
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
          const accessible = this.store.bindings().filter(b => bridge.eligible(b) && bridge.runtimes.canUse(b, interaction.user.id));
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
          const packet: Packet = JSON.parse(approval.packet);
          answers = Object.fromEntries(packet.params!.questions.map((q: any, i: number) => [q.id, interaction.fields.getTextInputValue(String(i))]));
        }
        await bridge.serial(() => bridge.decide(token!, action!, channelId, interaction.user.id, answers, interaction.id));
        void bridge.flush();
        return;
      }
      await interaction.editReply(discordEditPayload(delivery ?? card(result, { title: 'Diswarm', tone: 'info' }), [], [], this.config.artifacts));
    } catch (error) {
      const content = compact(error instanceof Error ? error.message : String(error));
      const failure = card(content, { title: 'Unable to complete that action', tone: 'warning' });
      if (!interaction.isChatInputCommand()) {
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
  deliverFactoryPosts(): Promise<void> {
    return this.board?.factory?.posts.deliver(this.taskPostPublisher().publish) ?? Promise.resolve();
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
          const existing=await this.recoverReceipt(channel,task.id,task.recordAfter!,undefined,renderedFooter(task.id,payload.card?.tone));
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
      const ownerForm = action === 'cancel' || action === 'hold';
      const workerForm = action === 'fail' || action === 'complete';
      if (interaction.isButton() && (ownerForm || workerForm)) {
        if (ownerForm && task.owner !== actor) throw new Error(`Only the task creator can ${action} it`);
        if (workerForm && (task.holder !== actor || task.state !== 'claimed')) throw new Error('This claim is no longer yours');
        if (epoch !== task.epoch || (ownerForm && state !== task.state) ||
            (action === 'hold' && String(task.holdRevision ?? 0) !== holdVersion)) throw new Error('This task control is out of date');
        const input = new TextInputBuilder().setCustomId('reason').setLabel(action === 'complete' ? 'Result (optional)' : 'Reason')
          .setStyle(TextInputStyle.Paragraph).setRequired(action !== 'complete').setMaxLength(2000);
        const title = action === 'complete' ? 'Complete task' : action === 'fail' ? 'Report task failure' : action === 'hold' ? 'Hold task' : 'Cancel task';
        const modal = new ModalBuilder().setCustomId(interaction.customId).setTitle(title)
          .addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(input));
        if (action === 'hold') modal.addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(
          new TextInputBuilder().setCustomId('kind').setLabel('Hold kind (optional)').setStyle(TextInputStyle.Short).setRequired(false).setMaxLength(64)));
        await interaction.showModal(modal); return;
      }
      if (!interaction.isButton() && (!interaction.isFromMessage() || (!ownerForm && !workerForm))) throw new Error('Unknown task form');
      await interaction.deferUpdate();
      acknowledged = true;
      if (this.closed || board.inThread(interaction.channelId!)?.id !== id)
        throw new Error('This task post is no longer active');
      const reason = interaction.isButton() ? undefined : interaction.fields.getTextInputValue('reason');
      if (action === 'launch' || action === 'pair' || action === 'review') {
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
      const response = { content: compact(error instanceof Error ? error.message : String(error)), flags: MessageFlags.Ephemeral as const, allowedMentions: { parse: [] } };
      if (acknowledged) await interaction.followUp(response);
      else await interaction.reply(response);
    }
  }
  private async interactBoard(interaction: ChatInputCommandInteraction | ButtonInteraction | ModalSubmitInteraction): Promise<void> {
    const board = this.board;
    const channel = interaction.channel;
    const forum = this.config.boardForumId;
    const inPost = channel?.isThread() && channel.parentId === forum;
    if (!board) {
      await interaction.reply({ content: 'The task board is unavailable on this host.', flags: MessageFlags.Ephemeral });
      return;
    }
    if (!inPost) {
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
      const response = { content: compact(error instanceof Error ? error.message : String(error)), allowedMentions: { parse: [] } };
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
      const reason = compact(error instanceof Error ? error.message : String(error));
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
  private async interactModel(interaction: Interaction): Promise<void> {
    if (!interaction.isChatInputCommand() && !interaction.isButton() && !interaction.isStringSelectMenu()) return;
      const bridge = this.bridge!;
      if (interaction.isChatInputCommand()) {
          await interaction.deferReply({flags:MessageFlags.Ephemeral});
      if (this.closed) throw new Error('Diswarm is shutting down. Try this action again after it reconnects.');
      const picker = await bridge.modelPicker(interaction.channelId!, interaction.user.id);
      await interaction.editReply(modelPickerPayload(picker));
    } else {
      const control = parseModelControl(interaction.customId);
      if (interaction.isStringSelectMenu() !== ['model', 'effort'].includes(control.action)) throw new Error('Unknown model control. Run `/diswarm model` again.');
      await interaction.deferUpdate();
      if (this.closed) throw new Error('Diswarm is shutting down. Try this action again after it reconnects.');
      const picker = await bridge.modelAction(interaction.channelId!, interaction.user.id, control.token, control.revision,
        control.action, interaction.isStringSelectMenu() ? interaction.values[0] : undefined);
      await interaction.editReply(modelPickerPayload(picker));
    }
  }
  private async interactGoal(interaction: Interaction): Promise<void> {
    if (!interaction.isChatInputCommand() && !interaction.isButton() && !interaction.isModalSubmit()) return;
    const bridge = this.bridge!;
    const channelId = interaction.channelId!;
    const reply = async (delivery: Delivery) =>
      (await interaction.editReply(discordEditPayload(delivery, [], [], this.config.artifacts))).id;
    if (interaction.isChatInputCommand()) {
      await interaction.deferReply();
      if (this.closed) throw new Error('Diswarm is shutting down. Try this action again after it reconnects.');
      await bridge.serial(() => bridge.showGoal(channelId, interaction.user.id, { id: interaction.id, edit: reply }));
      await bridge.flush();
      return;
    }
    const control = parseGoalControl(interaction.customId);
    if (interaction.isButton() && (control.action === 'create' || control.action === 'budget')) {
      // Opening a modal must be the initial response. Cached validation is fast;
      // submission checks the current daemon state again before any mutation.
      const state = bridge.goalForm(channelId, interaction.user.id, control.threadId, control.version, control.action);
      const modal = new ModalBuilder().setCustomId(interaction.customId)
        .setTitle(control.action === 'create' ? 'Create session goal' : 'Edit goal budget');
      if (control.action === 'create') modal.addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(
        new TextInputBuilder().setCustomId('objective').setLabel('Objective (starts work immediately)')
          .setStyle(TextInputStyle.Paragraph).setRequired(true).setMaxLength(4000)));
      const budget = new TextInputBuilder().setCustomId('budget').setLabel('Total token budget (optional)')
        .setPlaceholder('Blank removes the explicit budget; host limits still apply')
        .setStyle(TextInputStyle.Short).setRequired(false).setMaxLength(16);
      if (control.action === 'budget' && state.goal?.tokenBudget !== null && state.goal?.tokenBudget !== undefined) budget.setValue(String(state.goal.tokenBudget));
      modal.addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(budget));
      await interaction.showModal(modal);
      return;
    }
    const privateSource = interaction.message?.flags.has(MessageFlags.Ephemeral);
    const newGoalReply = interaction.isModalSubmit() && control.action === 'create'
      && (privateSource || this.store.goalCard(control.threadId)?.goal?.status === 'complete');
    if (newGoalReply) await interaction.deferReply();
    else await interaction.deferUpdate();
    try {
      if (this.closed) throw new Error('Diswarm is shutting down. Try this action again after it reconnects.');
      await bridge.serial(async () => {
        const input: { objective?: string; budget?: string } = {};
        if (interaction.isModalSubmit()) {
          if (control.action !== 'create' && control.action !== 'budget') throw new Error('Unknown goal form');
          input.budget = interaction.fields.getTextInputValue('budget');
          if (control.action === 'create') input.objective = interaction.fields.getTextInputValue('objective');
        }
        await bridge.goalAction(channelId, interaction.user.id, control.threadId, control.version, control.action, { ...input, interactionId: interaction.id },
          newGoalReply ? { id: interaction.id, edit: reply } : undefined);
      });
    } catch (error) {
      if (!newGoalReply) throw error;
      await reply(card(compact(error instanceof Error ? error.message : String(error)), { title: 'Session goal', tone: 'warning' }));
      return;
    }
    await bridge.flush();
    if (privateSource && !newGoalReply) {
      if (control.action !== 'refresh') await interaction.deleteReply();
      else {
        const binding = this.store.byChannel(channelId)!;
        await reply(goalCard(binding, this.store.goalCard(binding.threadId)!));
      }
    }
  }
  async createThread(thread: ThreadDescriptor, replacingChannelId?: string): Promise<string> {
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
  async checkThread(channelId: string): Promise<void> { await this.channel(channelId, false, true); }
  private async channel(id: string, activate = true, force = false, parentId = this.config.channelId): Promise<ThreadChannel> {
    let channel;
    try { channel = await this.client.channels.fetch(id, { force }); }
    catch (error) {
      if (discordNotFound(error, 10003)) throw new MissingThreadError(id);
      throw error;
    }
    if (!channel?.isThread() || channel.guildId !== this.config.guildId || channel.parentId !== parentId) throw new Error('Linked Discord thread is unavailable or outside the configured channel');
    if (activate && channel.archived && !channel.locked) await channel.setArchived(false);
    return channel;
  }
  private async runSessionAccess(member: string, id: string, mode:'read'|'write'='read') {
    return (
      /^\d{1,20}$/.test(id) && id !== this.config.channelId &&
      !!(await discordThreadAccess(
        this.client,
        this.config,
        this.config.channelId,
        ChannelType.GuildText,
        member,
        id,
        mode
      ))
    );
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
    try { channel = await this.channel(id, !task.audit && !task.contributor && !task.decision && !task.plan && !task.assigned && !task.publication && !task.managedReply, true, task.forum); }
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
      if (task.audit?.checkIn && !(await this.swarm?.followups?.mayDeliver(member,id,task.id,task.audit.checkIn)))
        throw new InactiveBoardPost('The PR check-in permission or original publication changed.');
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
  private fileReceipt(channelId: string, message: Message, delivery: Delivery, files: UploadFile[],
    approvalReview: Delivery['approvalReview'], retryAttachments: boolean): DeliveryReceipt {
    const uploaded: UploadedFile[] = [];
    const available = messageFiles(message);
    const expected = deliveryFiles(delivery, files, this.config.artifacts);
    for (const file of expected) {
      const attachment = available.find(a => a.name === file.name);
      if (attachment) uploaded.push({ name: file.name, hash: file.hash, id: attachment.id });
    }
    if (uploaded.length !== expected.length || uploaded.length !== available.length) {
      return { retryAttachments: true, approvalReview: approvalReview && { ...approvalReview, state: 'unavailable' } };
    }
    this.store.setMeta(attachmentReceiptKey(channelId, message.id, delivery), JSON.stringify(uploaded));
    return { approvalReview, ...(retryAttachments ? { retryAttachments: true } : {}) };
  }
  private async inboxNotice(owner: string, forum: string, marker: string, retry: boolean, allowed: () => Promise<boolean>) {
    try {
      const channel = await this.client.users.createDM(owner);
      if (channel.recipientId !== owner) throw new Error('The private notification recipient could not be verified.');
      if (retry) {
        const existing = await this.recoverReceipt(channel,marker,channel.id);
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
    marker: string,
    boundary: string,
    replyTo?: string,
    exactFooter?: string
  ) {
    const author = this.client.user?.id ?? (await this.client.rest.get(Routes.user('@me')) as APIUser).id;
    let before: string | undefined;
    for (;;) {
      const page = await channel.messages.fetch({ before,limit:100,cache:false });
      let oldest: string | undefined;
      for (const msg of page.values()) {
        if (!oldest || BigInt(msg.id) < BigInt(oldest)) oldest = msg.id;
        if (BigInt(msg.id) <= BigInt(boundary) || msg.author.id !== author || msg.reference?.messageId !== replyTo) continue;
        for (const part of msg.components) {
          const container = part.toJSON();
          if (container.type !== ComponentType.Container) continue;
          const footer = exactFooter ? container.components.findLast(part=>part.type===ComponentType.TextDisplay) : container.components.at(-1);
          if (footer?.type === ComponentType.TextDisplay && (exactFooter ? footer.content===exactFooter : footer.content.startsWith('-# ') && footer.content.endsWith(' · ' + marker))) return msg.id;
        }
      }
      if (page.size < 100 || !oldest || BigInt(oldest) <= BigInt(boundary)) return;
      if (before && BigInt(oldest) >= BigInt(before)) throw new Error('Could not advance the decision receipt lookup.');
      before = oldest;
    }
  }

  async send(channelId: string, delivery: Delivery, nonce: string, revisedWithoutReceipt = false, unconfirmedSend = false): Promise<string | (DeliveryReceipt & { id: string; needsEdit?: true })> {
    try {
      const channel = await this.deliveryChannel(channelId,delivery);
      const marker =
        delivery.swarmRun?.id ??
        delivery.boardTask?.audit?.marker ?? delivery.boardTask?.contributor?.marker ??
        delivery.boardTask?.decision?.marker ??
        delivery.boardTask?.plan?.marker ??
        delivery.boardTask?.assigned?.marker ??
        delivery.boardTask?.publication?.marker ??
        delivery.boardTask?.managedReply?.marker;
      if (unconfirmedSend && marker) {
        const boundary = this.board?.inThread(channelId)?.recordAfter;
        if (!boundary) throw new InactiveBoardPost('The original receipt post is unavailable');
        const existing = await this.recoverReceipt(
          channel,
          marker,
          boundary,
          delivery.boardTask?.replyTo,
          delivery.swarmRun ? renderedFooter(marker) : undefined
        );
        if (existing) {
          if (
            delivery.swarmRun ||
            delivery.boardTask?.audit || delivery.boardTask?.contributor ||
            delivery.boardTask?.publication ||
            delivery.boardTask?.managedReply
          ) await this.deliveryChannel(channelId, delivery);
          if (!delivery.artifacts?.length && !delivery.file && !revisedWithoutReceipt) return existing;
          if(!delivery.boardTask?.managedReply) this.store.setMeta(`attachments:${channelId}:${existing}`, '[]');
          return { id:existing,needsEdit:true };
        }
        await this.deliveryChannel(channelId,delivery);
      }
      let prepared = artifactUploads(this.store, delivery);
      let plan = prepareDiscordPayload(prepared.delivery, prepared.files, [], this.config.artifacts);
      let retryAttachments = false;
      const reply = delivery.boardTask?.replyTo ? { messageReference:delivery.boardTask.replyTo,failIfNotExists:true }
        : delivery.replyTo ? { messageReference:delivery.replyTo,failIfNotExists:false } : undefined;
      let sent: Message;
      try { sent = await channel.send({ ...plan.payload, reply, nonce, enforceNonce: true }); }
      catch (error) {
        retryAttachments = temporaryUploadFailure(error);
        if ((!uploadRejected(error) && !retryAttachments) || !plan.payload.files.length) throw error;
        console.error(`Discord file upload rejected: ${compact(String(error), 1000)}`);
        prepared = { delivery: withoutFiles(prepared.delivery, retryAttachments), files: [] };
        plan = prepareDiscordPayload(prepared.delivery, [], [], this.config.artifacts);
        if (
          delivery.swarmRun ||
          delivery.boardTask?.audit ||
          delivery.boardTask?.contributor ||
          delivery.boardTask?.publication ||
          delivery.boardTask?.managedReply
        )
        await this.deliveryChannel(channelId,delivery);
        sent = await channel.send({ ...plan.payload, reply, nonce, enforceNonce: true });
      }
      // Discord can return an older revision for this nonce, even with identical
      // filenames. Only a successful edit establishes which bytes it now holds.
      if (revisedWithoutReceipt) {
        this.store.setMeta(`attachments:${channelId}:${sent.id}`, '[]');
        return { id: sent.id, needsEdit: true };
      }
      // An enforced nonce may return a previous send with different attachments.
      // Record that message's ID so the outbox can reconcile by editing it.
      const receipt = this.fileReceipt(channelId, sent, prepared.delivery, prepared.files, plan.approvalReview, retryAttachments);
      return receipt.approvalReview || receipt.retryAttachments ? { id: sent.id, ...receipt } : sent.id;
    } catch (error) {
      if (delivery.boardTask?.replyTo && discordNotFound(error, 10008)) throw new InactiveBoardPost('The selected reply target is unavailable');
      if (discordNotFound(error, 10003)) throw new MissingThreadError(channelId);
      throw error;
    }
  }
  private async inspectPublicationEdit(
    current: Message,
    delivery: Delivery,
    prepared: ReturnType<typeof artifactUploads>,
    retained: UploadedFile[]
  ) {
    const publication = delivery.boardTask!.publication,
      correction = delivery.boardTask!.contributor?.correction,
      previousFooter = correction?.previousFooter ?? publication?.previousFooter,
      presentation = delivery.card!;
    const author = this.client.user?.id ?? (await this.client.rest.get(Routes.user('@me')) as APIUser).id;
    const text = (parts: APIMessageComponent[]) =>
      parts.flatMap((c) =>
        c.type === ComponentType.Container
      ? c.components.filter(p=>p.type===ComponentType.TextDisplay).map(p=>p.content):[]);
    const actual=text(current.components.map(c=>c.toJSON())), footer=actual.at(-1);
    const displayed=(d:Delivery,files:UploadFile[])=>text(prepareDiscordPayload(d,files,retained,this.config.artifacts).payload.components.map(c=>c.toJSON()));
    const expected=displayed(prepared.delivery,prepared.files);
    if (
      current.author.id !== author || (correction && current.id !== correction.message) ||
      current.reference?.messageId !== delivery.boardTask?.replyTo ||
      (footer !== renderedFooter(presentation.footer!, presentation.tone) &&
        (!previousFooter || footer !== renderedFooter(previousFooter, presentation.tone)))
    )
      throw new InactiveBoardPost('The Discord copy no longer matches the expected publication revision.');
    if (correction && footer !== renderedFooter(presentation.footer!, presentation.tone)) {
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
    } else if (footer !== renderedFooter(presentation.footer!, presentation.tone)) {
      if (!publication?.revision) throw new InactiveBoardPost('The previous Discord revision is unavailable.');
      const old = this.store.db
        .query<
          { before_copy: string },
          [string, string, string, number]
        >('SELECT before_copy FROM board_native_copy_edits WHERE forum=? AND origin=? AND native=? AND revision<=? AND before_copy IS NOT NULL ORDER BY revision DESC LIMIT 1')
        .get(delivery.boardTask!.forum, publication.origin, publication.native, publication.revision);
      if (!old) throw new InactiveBoardPost('The previous Discord revision is unavailable.');
      const before: Delivery = JSON.parse(old.before_copy).delivery;
      if (before.card?.footer !== publication?.previousFooter || actual[0] !== displayed(before, [])[0])
        throw new InactiveBoardPost('The previous Discord text changed independently.');
    } else if (actual[0] !== expected[0] && actual[0] !== displayed(withoutFiles(prepared.delivery, true), [])[0]) {
      throw new InactiveBoardPost('The published Discord text changed independently.');
    }
    if (!isDeepStrictEqual(expected, actual)) return;
    const visible=messageFiles(current), wanted=deliveryFiles(prepared.delivery,prepared.files,this.config.artifacts);
    if(visible.length!==wanted.length || (delivery.artifacts??[]).some(a=>!wanted.some(f=>f.name===a.name && f.hash===a.hash))) return;
    for (const file of wanted) {
      const seen = visible.find((f) => f.name === file.name);
      if (!seen) return;
      if (retained.some((f) => f.name === file.name && f.hash === file.hash && f.id === seen.id)) continue;
      const url = seen.url && discordMediaURL(seen.url);
      if (!url || !new URL(url).pathname.startsWith('/attachments/' + current.channelId + '/' + seen.id + '/')) return;
      const bytes=await downloadBoardAttachment({name:file.name,url,size:file.size,contentType:null},file.size);
      if(bytes.length!==file.size || sha256Hex(bytes)!==file.hash)return;
    }
    return this.fileReceipt(current.channelId, current, prepared.delivery, prepared.files, undefined, false);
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
      let prepared = artifactUploads(this.store, delivery, retained);
      if (delivery.swarmRun && current) {
        const author = this.client.user?.id ?? ((await this.client.rest.get(Routes.user('@me'))) as APIUser).id;
        const footer = renderedFooter(delivery.swarmRun.id);
        if (
          current.id !== id ||
          current.author.id !== author ||
          !current.components.some((part) => {
            const group = part.toJSON();
            return (
              group.type === ComponentType.Container &&
              group.components.findLast((c) => c.type === ComponentType.TextDisplay)?.content === footer
            );
          })
        )
          throw new InactiveBoardPost('The Discord message no longer identifies this run.');
        await this.deliveryChannel(channelId,delivery);
      }
      if (verifyCopy && current) {
        const settled=await this.inspectPublicationEdit(current,delivery,prepared,retained);
        await this.deliveryChannel(channelId,delivery);
        if (settled) return settled;
      }
      let plan = prepareDiscordEditPayload(prepared.delivery, prepared.files, retained, this.config.artifacts);
      let retryAttachments = false;
      let edited: Message;
      try { edited = await channel.messages.edit(id, plan.payload); }
      catch (error) {
        retryAttachments = temporaryUploadFailure(error);
        if ((!uploadRejected(error) && !retryAttachments) || !plan.payload.files.length) throw error;
        console.error(`Discord file upload rejected: ${compact(String(error), 1000)}`);
        prepared = { delivery: withoutFiles(prepared.delivery, retryAttachments), files: [] };
        plan = prepareDiscordEditPayload(prepared.delivery, [], [], this.config.artifacts);
        if(delivery.boardTask?.audit || delivery.boardTask?.contributor || delivery.boardTask?.publication || delivery.boardTask?.managedReply) await this.deliveryChannel(channelId,delivery);
        edited = await channel.messages.edit(id, plan.payload);
      }
      return this.fileReceipt(channelId, edited, prepared.delivery, prepared.files, plan.approvalReview, retryAttachments);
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
      await this.board?.factory?.posts.settled();
      await this.board?.factory?.replies.settled();
      await this.board?.close();
    })();
  }
  async close(): Promise<void> {
    try { await this.quiesce(); } finally { await this.client.destroy(); }
  }
}
