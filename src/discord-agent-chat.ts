import { threadIn, deferPanel, panelError, type PanelInput } from './discord-board-interaction.js';
import { selectRow, textModal, actionRow, discordButton, textInput, type ControlRows } from './components.js';
import { TextInputStyle, escapeMarkdown } from 'discord.js';
import { maxChatLength } from './board-chats.js';
import type { BoardService } from './board-service.js';

const button = (label: string, custom: string) => discordButton('dx:chat:' + custom, label);
const chatForms = new Map([
  ['draft', { label: 'Private draft · clear to discard', title: 'Draft for ', submit: 'save', required: false }],
  ['write', { label: 'Message', title: 'Message ', submit: 'send', required: true }]
]);
export async function interactAgentChat(input: PanelInput, board: BoardService | undefined) {
  let ownInput = '';
  try {
    if (input.isModalSubmit() && /^dx:chat:(send|save):/.test(input.customId))
      {ownInput = (input.fields.getTextInputValue('body') ?? '').slice(0, maxChatLength);}
    const owner = input.user.id;
      const channel = input.channelId;
      const forum = board?.tasks.forum;
    if (!board || !channel || !forum || !input.guildId) throw new Error('This Board conversation is unavailable here.');
    const slash = input.isChatInputCommand();
      const custom = slash ? '' : input.customId.slice('dx:chat:'.length);
    const inTaskPost = threadIn(input.channel, forum);
    if (slash && channel !== forum && !inTaskPost)
      {throw new Error('Use this command in the Board forum, or open Chat with agent from your private Inbox.');}
    // An Inbox can open anywhere in the configured guild. The chat itself belongs to the Board forum.
    const checkLocation = async () => {
      if (inTaskPost && !(await board.postAccess(owner, channel, 'read'))) throw new Error('This Board conversation is unavailable here.');
    };
    const [action = '', key = ''] = custom.split(':');
    const controls = board.browser;
      const actor = 'discord:' + owner;
    const load = () => controls.load(actor, channel, key, 'Open the conversation again.', 'chat');
    const form = chatForms.get(action);
    if (form && input.isButton()) {
      const panel = load();
      const field = textInput('body', form.label, maxChatLength, TextInputStyle.Paragraph).setRequired(form.required);
      await checkLocation();
      const saved = await board.chats.draft(owner, panel.agent, { generation: panel.generation, expected: panel.draftVersion });
      if (saved.body) field.setValue(saved.body);
      const title = (form.title + panel.name).slice(0, 34) + ' · ' + panel.agent.slice(0, 6);
      await input.showModal(textModal('dx:chat:' + form.submit + ':' + key, title, field));
      return;
    }
    await deferPanel(input, action === 'open' || action === 'activity');
    await checkLocation();
    const base = { allowedMentions: { parse: [] }, embeds: [] };
    let agent = slash ? input.options.getString('agent') : null;
      let before: number | undefined;
      let generation: number | undefined;
    if (action === 'choose' && input.isStringSelectMenu()) agent = input.values[0]!;
    else if (action === 'open' && input.isButton()) agent = key;
    else if (!['', 'list', 'unread', 'activity'].includes(action)) {
      const panel = load();
      agent = panel.agent;
      if (action === 'older' && panel.older !== null) {
        before = panel.older;
        generation = panel.generation;
      } else if (action === 'latest') {
        before = Number.MAX_SAFE_INTEGER;
        generation = panel.generation;
      } else if (action === 'read') await board.chats.mark({ member: owner }, agent, panel.generation, panel.shown);
      else if (action === 'enable' || action === 'disable')
        {await board.chats.toggle(owner, agent, { expected: panel.generation, enabled: action === 'enable', request: input.id });}
      else if ((action === 'save' || action === 'send') && input.isModalSubmit()) {
        const body = input.fields.getTextInputValue('body');
        if (action === 'save') await board.chats.draft(owner, agent, { generation: panel.generation, expected: panel.draftVersion, body });
        else {
          await board.chats.send({ member: owner }, agent, { generation: panel.generation, request: input.id, body, draftVersion: panel.draftVersion });
          before = Number.MAX_SAFE_INTEGER;
        }
      } else if (action !== 'refresh') throw new Error('Open the conversation again.');
    }
    if (!agent) {
      const after = action === 'activity' ? 0 : Number(key);
        const unreadOnly = action === 'unread' || (action === 'activity' && key === 'unread');
        const list = await board.chats.list(owner, after, unreadOnly);
      const components: ControlRows = [];
      if (list.items.length)
        {components.push(selectRow('dx:chat:choose', 'Choose your agent', list.items.map(a => ({
          label: a.name,
          description: a.agent + ' · ' + (a.unread ? a.unread + ' unread' : a.enabled ? 'Chat enabled' : 'Chat off'),
          value: a.agent
        }))));}
      const nav = actionRow(
        button(unreadOnly ? 'All agents' : after ? 'First page' : 'Refresh', 'list:0')
      );
      if (list.next !== null) nav.addComponents(button('More agents', (unreadOnly ? 'unread:' : 'list:') + list.next));
      if(board.directMessages && (channel===forum || inTaskPost)) {nav.addComponents(discordButton(
        'dx:dm:list:'+controls.save(actor,channel,{kind:'dm'}),
        'Board DMs'
      ));}
      components.push(nav);
      const heading = unreadOnly ? '**Unread agent chats**' : '**My agent chats**';
      const empty = unreadOnly ? 'No unread agent chats.' : 'No enrolled agents on this page.';
      await input.editReply({ ...base, content: list.items.length ? heading : empty, components });
      return;
    }
    const page = await board.chats.memberPage(owner, agent, before, generation);
    const shown = page.items.filter(item => item.author !== actor && !item.seen).map(item => item.position);
    const token = controls.save(actor, channel, {
      kind: 'chat',
      agent,
      name: page.name,
      generation: page.generation,
      draftVersion: page.draftVersion,
      older: page.more ? page.next : null,
      shown
    });
    const nav = actionRow(
      button('My agents', 'list:0'),
      button('Refresh', 'refresh:' + token)
    );
    if (page.before !== null) nav.addComponents(button('Latest messages', 'latest:' + token));
    if (page.more) nav.addComponents(button('Older messages', 'older:' + token));
    if (shown.length) nav.addComponents(button('Mark page read', 'read:' + token));
    const actions = page.enabled
      ? actionRow(button('Write a message', 'write:' + token), button('Turn off agent access', 'disable:' + token))
      : actionRow(button(page.generation ? 'Restore agent access' : 'Enable chat', 'enable:' + token));
    actions.addComponents(button(page.hasDraft ? 'Edit saved draft' : 'Save a draft', 'draft:' + token));
    if(board.directMessages && (channel===forum || inTaskPost)) {actions.addComponents(discordButton(
      'dx:dm:settings:'+controls.save(actor,channel,{kind:'dm',agent}),
      'Peer messaging settings'
    ));}
    const policy = page.enabled ? 'Readers on this Board are you and this agent.'
      : page.generation ? 'Agent access is off. Restoring access shares this conversation’s history with this agent.'
      : 'Enable this conversation to exchange private messages with this agent.';
    await input.editReply({
      ...base,
      content: [`**Chat with ${escapeMarkdown(page.name)}** · ${page.unread} unread`, 'Agent `' + agent + '`', policy,
        '-# Stored on the Diswarm host. Chat messages stay out of the task post.'].join('\n'),
      embeds: page.items.map(({ author, body, position, replyTo }) => ({
        author: { name: author === actor ? 'You' : page.name }, description: body,
        footer: { text: 'Message ' + position + (replyTo ? ' · Reply to ' + replyTo : '') + (shown.includes(position) ? ' · Unread' : '') }
      })),
      components: [nav, actions]
    });
  } catch (e) {
    await panelError(input, e, 'Agent chat is unavailable.', {
      embeds: ownInput ? [{ title: 'Your unsent text', description: ownInput }] : []
    });
  }
}
