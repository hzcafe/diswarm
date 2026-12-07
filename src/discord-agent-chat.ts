import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
  ModalBuilder,
  StringSelectMenuBuilder,
  TextInputBuilder,
  TextInputStyle,
  escapeMarkdown,
  type ChatInputCommandInteraction,
  type ButtonInteraction,
  type StringSelectMenuInteraction,
  type ModalSubmitInteraction,
  type SlashCommandSubcommandGroupBuilder
} from 'discord.js';
import { maxChatLength } from './board-chats.js';
import type { BoardService } from './board-service.js';

export function agentChatCommand(group: SlashCommandSubcommandGroupBuilder) {
  return group.addSubcommand((c) =>
    c
      .setName('chat')
      .setDescription('Open a private Board conversation with one of your agents')
      .addStringOption((o) => o.setName('agent').setDescription('Exact enrollment ID, or leave blank to pick an agent'))
  );
}
const button = (label: string, custom: string) =>
  new ButtonBuilder()
    .setLabel(label)
    .setStyle(ButtonStyle.Secondary)
    .setCustomId('dx:chat:' + custom);
type Input = ChatInputCommandInteraction | ButtonInteraction | StringSelectMenuInteraction | ModalSubmitInteraction;
export async function interactAgentChat(input: Input, board: BoardService | undefined) {
  let ownInput = '';
  try {
    if (input.isModalSubmit() && /^dx:chat:(send|save):/.test(input.customId))
      ownInput = (input.fields.getTextInputValue('body') ?? '').slice(0, maxChatLength);
    const owner = input.user.id,
      channel = input.channelId,
      forum = board?.tasks.forum;
    if (!board || !channel || !forum || !input.guildId) throw new Error('This Board conversation is unavailable here.');
    const slash = input.isChatInputCommand(),
      custom = slash ? '' : input.customId.slice('dx:chat:'.length);
    const inTaskPost = input.channel?.isThread() && input.channel.parentId === forum;
    if (slash && channel !== forum && !inTaskPost)
      throw new Error('Use this command in the Board forum, or open Chat with agent from your private Inbox.');
    // An Inbox can open anywhere in the configured guild. The chat itself belongs to the Board forum.
    const allowedHere = () => !inTaskPost || board.postAccess(owner, channel, 'read');
    const [action, key] = custom.split(':');
    const controls = board.browser,
      actor = 'discord:' + owner;
    if ((action === 'write' || action === 'draft') && input.isButton()) {
      const panel = controls.load(actor, channel, key!);
      if (panel.kind !== 'chat') throw new Error('Open the conversation again.');
      const field = new TextInputBuilder()
        .setCustomId('body')
        .setLabel(action === 'draft' ? 'Private draft · clear to discard' : 'Message')
        .setStyle(TextInputStyle.Paragraph)
        .setMaxLength(maxChatLength)
        .setRequired(action === 'write');
      if (!(await allowedHere())) throw new Error('This Board conversation is unavailable here.');
      const saved = await board.chats.draft(owner, panel.agent, panel.generation, panel.draftVersion);
      if (saved.body) field.setValue(saved.body);
      const title = (action === 'draft' ? 'Draft for ' : 'Message ') + panel.name;
      await input.showModal(
        new ModalBuilder()
          .setCustomId('dx:chat:' + (action === 'draft' ? 'save:' : 'send:') + key)
          .setTitle(title.slice(0, 34) + ' · ' + panel.agent.slice(0, 6))
          .addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(field))
      );
      return;
    }
    if (slash || action === 'open' || action === 'activity') await input.deferReply({ flags: MessageFlags.Ephemeral });
    else if (input.isModalSubmit() && !input.isFromMessage()) await input.deferReply({ flags: MessageFlags.Ephemeral });
    else await input.deferUpdate();
    if (!(await allowedHere())) throw new Error('This Board conversation is unavailable here.');
    const base = { allowedMentions: { parse: [] }, embeds: [] };
    let agent = slash ? input.options.getString('agent') : null,
      before: number | undefined,
      generation: number | undefined;
    if (action === 'choose' && input.isStringSelectMenu()) agent = input.values[0]!;
    else if (action === 'open' && input.isButton()) agent = key ?? null;
    else if (action && action !== 'list' && action !== 'unread' && action !== 'activity') {
      const panel = controls.load(actor, channel, key!);
      if (panel.kind !== 'chat') throw new Error('Open the conversation again.');
      agent = panel.agent;
      if (action === 'older' && panel.older !== null) {
        before = panel.older;
        generation = panel.generation;
      } else if (action === 'latest') {
        before = Number.MAX_SAFE_INTEGER;
        generation = panel.generation;
      } else if (action === 'read') await board.chats.mark({ member: owner }, agent, panel.generation, panel.shown);
      else if (action === 'enable' || action === 'disable')
        await board.chats.toggle(owner, agent, panel.generation, action === 'enable', input.id);
      else if (action === 'save' && input.isModalSubmit())
        await board.chats.draft(
          owner,
          agent,
          panel.generation,
          panel.draftVersion,
          input.fields.getTextInputValue('body')
        );
      else if (action === 'send' && input.isModalSubmit()) {
        await board.chats.send(
          { member: owner },
          agent,
          panel.generation,
          input.id,
          input.fields.getTextInputValue('body'),
          panel.draftVersion
        );
        before = Number.MAX_SAFE_INTEGER;
      } else if (action !== 'refresh') throw new Error('Open the conversation again.');
    }
    if (!agent) {
      const after = action === 'activity' ? 0 : Number(key ?? 0),
        unreadOnly = action === 'unread' || (action === 'activity' && key === 'unread'),
        list = await board.chats.list(owner, after, unreadOnly);
      const components: (ActionRowBuilder<StringSelectMenuBuilder> | ActionRowBuilder<ButtonBuilder>)[] = [];
      if (list.items.length)
        components.push(
          new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
            new StringSelectMenuBuilder()
              .setCustomId('dx:chat:choose')
              .setPlaceholder('Choose your agent')
              .addOptions(
                list.items.map((a) => ({
                  label: a.name,
                  description:
                    a.agent + ' · ' + (a.unread ? a.unread + ' unread' : a.enabled ? 'Chat enabled' : 'Chat off'),
                  value: a.agent
                }))
              )
          )
        );
      const nav = new ActionRowBuilder<ButtonBuilder>().addComponents(
        button(unreadOnly ? 'All agents' : after ? 'First page' : 'Refresh', 'list:0')
      );
      if (list.next !== null) nav.addComponents(button('More agents', (unreadOnly ? 'unread:' : 'list:') + list.next));
      if(board.directMessages && (channel===forum || inTaskPost)) nav.addComponents(new ButtonBuilder().setLabel('Board DMs').setStyle(ButtonStyle.Secondary)
        .setCustomId('dx:dm:list:'+controls.save(actor,channel,{kind:'dm'})));
      components.push(nav);
      await input.editReply({
        ...base,
        content: list.items.length
          ? unreadOnly
            ? '**Unread agent chats**'
            : '**My agent chats**'
          : unreadOnly
            ? 'No unread agent chats.'
            : 'No enrolled agents on this page.',
        components
      });
      return;
    }
    const page = await board.chats.memberPage(owner, agent, before, generation);
    const token = controls.save(actor, channel, {
      kind: 'chat',
      agent,
      name: page.name,
      generation: page.generation,
      draftVersion: page.draftVersion,
      older: page.more ? page.next : null,
      shown: page.items.filter((i) => i.author !== actor && !i.seen).map((i) => i.position)
    });
    const nav = new ActionRowBuilder<ButtonBuilder>().addComponents(
      button('My agents', 'list:0'),
      button('Refresh', 'refresh:' + token)
    );
    if (page.before !== null) nav.addComponents(button('Latest messages', 'latest:' + token));
    if (page.more) nav.addComponents(button('Older messages', 'older:' + token));
    if (page.items.some((i) => i.author !== actor && !i.seen))
      nav.addComponents(button('Mark page read', 'read:' + token));
    const actions = new ActionRowBuilder<ButtonBuilder>();
    if (page.enabled)
      actions.addComponents(
        button('Write a message', 'write:' + token),
        button('Turn off agent access', 'disable:' + token)
      );
    else actions.addComponents(button(page.generation ? 'Restore agent access' : 'Enable chat', 'enable:' + token));
    actions.addComponents(button(page.hasDraft ? 'Edit saved draft' : 'Save a draft', 'draft:' + token));
    if(board.directMessages && (channel===forum || inTaskPost)) actions.addComponents(new ButtonBuilder().setLabel('Peer messaging settings').setStyle(ButtonStyle.Secondary)
      .setCustomId('dx:dm:settings:'+controls.save(actor,channel,{kind:'dm',agent})));
    const name = escapeMarkdown(page.name);
    await input.editReply({
      ...base,
      content:
        '**Chat with ' +
        name +
        '** · ' +
        page.unread +
        ' unread\nAgent `' +
        agent +
        '`\n' +
        (page.enabled
          ? 'Readers on this Board are you and this agent.'
          : page.generation
            ? 'Agent access is off. Restoring access shares this conversation’s history with this agent.'
            : 'Enable this conversation to exchange private messages with this agent.') +
        '\n-# Stored on the Diswarm host. Chat messages stay out of the task post.',
      embeds: page.items.map((i) => ({
        author: { name: i.author === actor ? 'You' : page.name },
        description: i.body,
        footer: {
          text:
            'Message ' +
            i.position +
            (i.replyTo ? ' · Reply to ' + i.replyTo : '') +
            (i.author !== actor && !i.seen ? ' · Unread' : '')
        }
      })),
      components: [nav, actions]
    });
  } catch (e) {
    const response = {
      content: e instanceof Error ? e.message : 'Agent chat is unavailable.',
      embeds: ownInput ? [{ title: 'Your unsent text', description: ownInput }] : [],
      components: [],
      allowedMentions: { parse: [] }
    };
    if (input.deferred || input.replied) await input.editReply(response);
    else await input.reply({ ...response, flags: MessageFlags.Ephemeral });
  }
}
