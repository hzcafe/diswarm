import { deferPanel, forumPanelLocation, panelError, type PanelInput } from './discord-board-interaction.js';
import { discordButton, indexedSelect, textModal } from './components.js';
import type { BoardService } from './board-service.js';
import type { DMPanel } from './board-direct-messages.js';
import { field, row, type Rows } from './discord-space-controls.js';
import { downloadBoardAttachment } from './inbound-media.js';
import { compact } from './render.js';

const control = (label: string, action: string, key: string) =>
  discordButton('dx:dm:' + action + ':' + key, label);
const pick = (label: string, action: string, key: string, labels: string[]) =>
  indexedSelect('dx:dm:' + action + ':' + key, label, labels);
const showActor = (a: string) => (a.startsWith('discord:') ? '<@' + a.slice(8) + '>' : '`' + a + '`');
export async function interactDirectMessages(
  input: PanelInput,
  board: BoardService | undefined,
  fetchFile = downloadBoardAttachment
) {
  let unsent = '';
  try {
    if (input.isModalSubmit()) unsent = input.fields.getTextInputValue('body');
    const d = board?.directMessages; const location = forumPanelLocation(input, board?.tasks.forum);
    if (!board || !d || !location || !input.guildId) throw new Error('Open direct messages in the Board forum or one of its posts.');
    const { channel, member, actor, forum } = location;
    const slash = input.isChatInputCommand();
      const [action, key] = slash ? ['list', ''] : input.customId.slice('dx:dm:'.length).split(':');
    const reader = { member };
    const allowed = async () => {
      if (
        !(await board.postAccess(member, forum, 'read')) ||
        (channel !== forum && !(await board.postAccess(member, channel, 'read')))
      )
        {throw new Error('This Board conversation is unavailable.');}
    };
    const panel = slash ? { kind: 'dm' as const } : board.browser.load(actor, channel, key!, 'Reopen Board direct messages.', 'dm');
    const save = (v: Omit<DMPanel, 'kind'>) => board.browser.save(actor, channel, { kind: 'dm', ...v });
    const button = (label: string, act: string, p: Omit<DMPanel, 'kind'>) => control(label, act, save(p));
    if (action === 'write' && input.isButton() && panel.id) {
      await allowed();
      const current = await d.view(reader, panel.id);
      if (
        !current.participant ||
        current.version !== panel.version ||
        !(await board.postAccess(member, forum, 'write'))
      )
        {throw new Error('Reopen the conversation to check its current audience.');}
      await input.showModal(
        textModal('dx:dm:send:' + key, 'Write a Board message',
          field('body', 'Message', 1800, true),
          field('reply', 'Reply to message number (optional)', 15, false, false))
      );
      return;
    }
    await deferPanel(input);
    await allowed();
    let audience: { id: string; version: string } | undefined;
    const reply = async (
      content: string,
      components: Rows,
      embeds: Array<{ description: string; footer?: { text: string } }> = []
    ) => {
      await allowed();
      if (audience) await d.verify(reader, audience.id, audience.version);
      await input.editReply({ content, components, embeds, attachments: [], allowedMentions: { parse: [] } });
    };
    const selected = input.isStringSelectMenu() ? panel.choices?.[Number(input.values[0])] : undefined;
    if (input.isStringSelectMenu() && !selected) throw new Error('Select an entry from the displayed page.');
    const manage = slash ? input.options.getString('agent-access') : panel.agent;
    const target = slash ? input.options.getString('with') : action === 'pick-contact' ? selected : undefined;
    const file = slash ? input.options.getAttachment?.('file') : undefined;
    if (file && !target) throw new Error('Choose the recipient in the with option to preview this file.');
    if (manage && target) throw new Error('Choose either a recipient or agent settings.');
    if (manage) {
      const status = await d.permission(
        member,
        manage,
        action === 'enable' || action === 'disable'
          ? { expected: panel.consent!, enabled: action === 'enable', request: input.id }
          : undefined
      );
      return await reply(
        '**Agent peer messaging** · `' +
          manage +
          '`\n' +
          (status.enabled ? 'Enabled' : 'Off') +
          '\nWhen enabled, this agent can message Board members and other enabled agents. Its owner, current Board operators and their designated read-only observers can read those conversations. Turning access back on restores their history.',
        [
          row(
            button(
              status.enabled ? 'Turn off peer messaging' : 'Enable peer messaging',
              status.enabled ? 'disable' : 'enable',
              { agent: manage, consent: status.version }
            ),
            button('My conversations', 'list', {})
          )
        ]
      );
    }
    let id = action === 'pick-pair' ? selected : panel.id;
    if (target) {
      const opened = await d.open(reader, /^\d{15,20}$/.test(target) ? 'discord:' + target : target);
      if (opened.kind === 'owner-chat') {
        if (file)
          {throw new Error('This pair uses your existing agent chat. Direct-message uploads apply to peer conversations.');}
        return await reply('Your existing agent conversation contains this pair’s history and access settings.', [
          row(
            discordButton('dx:chat:open:' + opened.agent, 'Open agent chat')
          )
        ]);
      }
      id = opened.id;
    }
    if (id) {
      if (action === 'share-file' && panel.upload) {
        await d.sharePreview(member, { id, version: panel.version! }, { token: key!, upload: panel.upload }, fetchFile);
      }
      if (action === 'file' && panel.file) {
        const f = await d.download(reader, id, panel.file);
        await allowed();
        await d.verify(reader, id, panel.version!);
        await input.editReply({
          content: '**Board DM attachment** · #' + panel.file,
          files: [{ name: f.name, attachment: f.bytes }],
          attachments: [],
          embeds: [],
          components: [row(button('Conversation', 'view', { id }))],
          allowedMentions: { parse: [] }
        });
        return;
      }
      if (action === 'send' && input.isModalSubmit()) {
        const pos = input.fields.getTextInputValue('reply')?.trim();
        await d.send(reader, { id, version: panel.version! }, { request: input.id, body: unsent, replyTo: pos ? Number(pos) : undefined });
        unsent = '';
      } else if (action === 'seen') await d.mark(reader, id, panel.version!, panel.head!);
      const v = await d.view(reader, id, { before: action === 'older' ? panel.older : undefined });
      audience = { id, version: v.version };
      const token = save({ ...audience, head: v.head, older: v.older ?? undefined });
      const nav = [button('Conversations', 'list', {}), control('Latest', 'view', token)];
      if (v.older) nav.push(control('Older messages', 'older', token));
      if (v.participant && v.unread && v.head) nav.push(control('Mark through this page', 'seen', token));
      if (v.participant && (await board.postAccess(member, forum, 'write'))) nav.push(control('Write', 'write', token));
      const observers = v.readers.filter(reader => !v.writers.includes(reader));
      const heading = '**Board DM** · ' + v.writers.map(showActor).join(' and ') +
        '\nThe two participants can write. Agent owners, current Board operators and their designated read-only observers can also read the history.';
      let summary = heading + (observers.length ? '\nAdditional readers · ' + observers.map(showActor).join(', ') : '') +
        (v.participant ? '\n' + v.unread + ' unread' : '\nRead-only observer');
      const embeds = v.items.map(m => ({
        description: m.body || m.file || '(empty)',
        footer: { text: m.author + ' · #' + m.position + (m.replyTo ? ' · Reply to #' + m.replyTo : '') }
      }));
      const rows = [row(...nav)];
      const downloads = v.items.filter(m => m.file).map(m =>
        button(compact('File #' + m.position + ' · ' + m.file, 80), 'file', { ...audience, file: m.position }));
      if (downloads.length) rows.push(row(...downloads));
      if (file) {
        if (!d.fileLimit || file.size > d.fileLimit)
          {throw new Error('File sharing is disabled or this file exceeds the configured size limit.');}
        const { name, url, contentType, size } = file;
        rows.push(row(button(compact('Share ' + name, 80), 'share-file', { ...audience, upload: { name, url, contentType, size } })));
      }
      // Discord caps message content at 2000 characters. A long reader list moves to its own paged view.
      if (summary.length > 1900) {
        if (action === 'audience') {
          const start = panel.head ?? 0; const next = start + 12;
          const buttons = [control('Conversation', 'view', token)];
          if (next < v.readers.length) buttons.push(button('More readers', 'audience', { id, head: next }));
          return await reply('**Readers**\n' + v.readers.slice(start, next).map(showActor).join('\n'), [row(...buttons)]);
        }
        summary = heading;
        rows.push(row(button('View all readers', 'audience', { id, head: 0 })));
      }
      return await reply(summary, rows, embeds);
    }
    const contacts = action === 'contacts' || action === 'more-contacts';
    const observed = action === 'observed' || (action === 'more' && panel.observed === true);
    const after = action === 'more' || action === 'more-contacts' ? panel.after : undefined;
    const rows: Rows = [];
    if (contacts) {
      const list = await d.contacts(reader, after);
      const token = save({ choices: list.items, after: list.next ?? undefined });
      if (list.items.length) rows.push(pick('Choose a recipient', 'pick-contact', token, list.labels));
      const buttons = [button('My conversations', 'list', {})];
      if (list.next) buttons.push(control('More recipients', 'more-contacts', token));
      rows.push(row(...buttons));
      return await reply('**Start a Board DM** · Choose a participant to review the audience.', rows);
    }
    const list = await d.list(reader, observed, after);
    const token = save({ choices: list.items.map((v) => v.id), after: list.next ?? undefined, observed });
    if (list.items.length)
      {rows.push(
        pick(
          'Open conversation',
          'pick-pair',
          token,
          list.items.map(
            (v) => v.writers.filter((a) => a !== actor).join(' and ') + (v.unread ? ' · ' + v.unread + ' unread' : '')
          )
        )
      );}
    const buttons = [
      button('Start conversation', 'contacts', {}),
      button(observed ? 'My conversations' : 'Observed conversations', observed ? 'list' : 'observed', {})
    ];
    if (list.next) buttons.push(control('More conversations', 'more', token));
    rows.push(row(...buttons));
    await reply(observed ? '**Conversations I can observe**' : '**My Board DMs**', rows);
  } catch (e) {
    await panelError(input, e, 'This Board conversation is unavailable.', {
      attachments: [], embeds: unsent ? [{ title: 'Your unsent text', description: unsent.slice(0, 1800) }] : []
    });
  }
}
