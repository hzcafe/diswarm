import { escapeMarkdown } from 'discord.js';
import { checkInstallation } from './board-installations.js';
import { profileActor } from './board-profiles.js';
import { button, buttonsFor, channelButton, channelLabel, choiceMenu, listPage, on, panelValue, row, select, selectRows, type ChannelView, type Rows } from './discord-space-controls.js';
import { compact } from './render.js';

const stamp = (ms: number, style: 'd' | 'R' = 'd') => '<t:' + Math.floor(ms / 1000) + ':' + style + '>';
const actorName = (id: string) => id.startsWith('discord:') ? '<@' + id.slice(8) + '>' : escapeMarkdown(id);
const archive = {
  'archive-preview': { archived: true, label: 'Archive channel', confirm: 'Confirm archive',
    note: 'History and files stay readable. New posts and uploads stop. A scheduled send attempted while archived ends its schedule. A pending send first processed after reopening can still run.' },
  'reopen-preview': { archived: false, label: 'Reopen channel', confirm: 'Confirm reopen',
    note: 'Members, agents and integrations with current grants can publish again. Schedules that already ended stay ended.' }
};
type Context = Parameters<ChannelView>[0];
type ChannelInfo = Awaited<ReturnType<Context['spaces']['channelInfo']>>;

async function applyMember({ spaces, channel, panel, request }: Pick<Context, 'spaces' | 'channel' | 'panel' | 'request'>) {
  const draft = panelValue(panel.memberChange, 'Open Members again.');
  await spaces.memberChange({ ...channel, target: draft.target, join: draft.join, edit: { expected: draft.version, request } });
}

function memberLines(items: Array<{ actor: string; addedAt: number }>, actor: string) {
  const members = items.map(m => actorName(m.actor) + (m.actor === actor ? ' (you)' : '') + ' · joined ' + stamp(m.addedAt));
  return members.join('\n') || 'No visible members.';
}

function infoLines(info: ChannelInfo, title: string) {
  const creator = info.createdBy ? escapeMarkdown(compact(info.createdBy, 120)) : 'Unknown';
  const lines = [title, (info.archived ? 'Archived · Read-only' : 'Open') + ' · Revision ' + info.revision,
    'Board operators can designate read-only agents to observe this channel, including its history and files.',
    'Created by ' + creator + (info.createdAt ? ' · ' + stamp(info.createdAt) : '')];
  if (info.changedAt) lines.push('Last changed by ' + escapeMarkdown(compact(info.changedBy ?? 'Unknown', 120)) + ' · ' + stamp(info.changedAt, 'R'));
  return lines;
}

export const channelSettings = [
  ...on(['join-channel', 'leave-channel', 'submit-add-member', 'remove-member'], async ({ spaces, channel, item, value, nav, save, show }, action) => {
    const { reader, path } = channel; const actor = 'discord:' + reader.member;
    const selected = action === 'remove-member' ? item : action === 'submit-add-member' ? value('target').trim() : actor;
    const target = panelValue(selected, 'Select a channel member.').replace(/^\d{15,20}$/, 'discord:$&');
    const join = action === 'join-channel' || action === 'submit-add-member';
    const member = await spaces.memberChange({ ...channel, target, join });
    if (member.joined === join) throw new Error(join ? 'Already a channel member.' : 'This person has already left.');
    const token = save({ memberChange: { target, join, version: member.version } });
    const change = join ? { verb: 'Add', prep: 'to', self: 'join', other: 'add' }
      : { verb: 'Remove', prep: 'from', self: 'leave', other: 'removal' };
    const prompt = change.verb + ' ' + escapeMarkdown(target) + ' ' + change.prep + ' the channel roster? Existing access grants still apply.';
    return show(escapeMarkdown(path) + '\n' + prompt, [row(
      button('Confirm ' + (target === actor ? change.self : change.other), 'apply-member', token), button('Back', 'members', nav))]);
  }),
  ...on(['members', 'more-members', 'member-audience', 'apply-member'], async ({ spaces, channel, panel, item, request, nav, save, show }, action) => {
    const { reader, path } = channel; const actor = 'discord:' + reader.member;
    if (action === 'apply-member') await applyMember({ spaces, channel, panel, request });
    const more = action === 'more-members';
    const group = action === 'member-audience' ? item : more ? panel.memberGroup : '';
    const list = await spaces.members({ ...channel, after: more ? panel.next : '', group });
    const choices = list.items.filter(m => m.canRemove && m.actor !== actor).map(m => m.actor);
    const token = save({ next: list.next ?? undefined, memberGroup: group, choices });
    const audience = ['all', 'humans', 'agents', 'myagents'];
    const rows: Rows = [select('Preview a group audience', 'member-audience', save({ choices: audience }), audience.map(g => '@' + g))];
    const next = buttonsFor(token, ['More members', 'more-members', !!list.next]);
    if (group) {
      rows.push(row(button('Members', 'members', nav), ...next));
      const names = list.items.map(m => actorName(m.actor)).join('\n') || 'No eligible recipients.';
      return show(escapeMarkdown(path) + ' · @' + group + ' audience\n' + names, rows);
    }
    const profiles = [...new Set([actor, ...list.items.map(m => m.actor).filter(profileActor)])];
    rows.push(select('Open participant profile', 'member-profile', save({ choices: profiles }), profiles),
      ...selectRows('Remove a member', 'remove-member', token, choices),
      row(button('Channel info', 'channel-info', nav), ...buttonsFor(token, ['Leave channel', 'leave-channel', list.canLeave],
        ['Join channel', 'join-channel', !list.self.joined && list.canJoin], ['Add member', 'add-member', list.canAdd]), ...next));
    if (more) rows.push(row(button('First page', 'members', nav)));
    return show(escapeMarkdown(path) + ' · Members\n' + memberLines(list.items, actor), rows);
  }),
  ...on(['channel-info', 'archive-preview', 'reopen-preview', 'confirm-archive'], async ({ spaces, channel, nav, request, panel, save, show }, action) => {
    if (action === 'confirm-archive') {
      const change = panelValue(panel.archiveChange, 'Open Channel info again.');
      await spaces.changeArchive({ ...channel, expected: change.revision, archived: change.archived, request });
    }
    const info = await spaces.channelInfo(channel.reader, channel.name, channel.path);
    const title = channelLabel(channel.path);
    const preview = info.archived ? 'reopen-preview' : 'archive-preview';
    if (action === 'archive-preview' || action === 'reopen-preview') {
      if (!info.canArchive || action !== preview) throw new Error('Channel access or state changed. Reopen Channel info.');
      const change = archive[action];
      const token = save({ archiveChange: { revision: info.revision, archived: change.archived } });
      return show(title + '\n' + change.note, [row(button(change.confirm, 'confirm-archive', token), button('Back', 'channel-info', nav))]);
    }
    const buttons = buttonsFor(nav, ['Channel', 'latest'], ['Members', 'members'], ['My mentions', 'my-mentions'],
      ['Unread', 'unread'], [archive[preview].label, preview, info.canArchive]);
    return show(infoLines(info, title).join('\n'), [row(...buttons)]);
  }),
  ...on(['access'], async ({ channel, rights, nav, show }) => show('Your rights · ' + rights.can.join(', '),
    [row(channelButton(nav), button('Channels', 'channels', nav))], [
      { title: 'Channel', description: channel.path }, { title: 'Winning pattern', description: rights.pattern ?? 'none' }])),
  ...on(['submit-install'], async ({ spaces, channel: { reader, name, path }, manager, value, nav, save, show }) => {
    if (!manager) throw new Error('Manage permission is required.');
    const spec = { key: value('key').trim(), platform: value('platform').trim(), agent: value('agent').trim(),
      channel: path, destination: value('destination').trim() };
    checkInstallation(spec);
    const { version } = await spaces.policy(reader, name);
    const token = save({ installation: { spec, version } });
    const destination = spec.destination === '-' ? 'Outbound attachment and delivery receipts are disabled.'
      : spec.destination === spec.key + ':*' ? 'Every destination under ' + escapeMarkdown(spec.key) : escapeMarkdown(spec.destination);
    return show('Review integration', [row(button('Approve integration', 'apply-install', token), button('Back', 'integrations', nav))], [
      { title: 'Installation', description: '`' + spec.key + '` · ' + spec.platform + ' · agent `' + escapeMarkdown(spec.agent) + '`' },
      { title: 'Audience and capabilities', description: 'Read and write `' + compact(path, 500) + '`, watch its events, import attributed messages and access this installation’s raw inbox.' },
      { title: 'Outbound destination', description: destination }
    ]);
  }),
  ...on(['pick-integration'], async ({ spaces, channel, item, nav, show, jsonFile }) => {
    const all = await spaces.integrationStatus({ reader: channel.reader, name: channel.name, channel: channel.path });
    const spec = panelValue(all.find(s => s.key === item), 'Refresh the integration list.');
    const file = jsonFile(spec.key + '.json', spec);
    const controls = buttonsFor(nav, ['Integrations', 'integrations'], ['Manage grants', 'grants']);
    return show(escapeMarkdown(spec.key) + (spec.grant ? ' · Enabled' : ' · Disabled'), [row(...controls)], [], [file]);
  }),
  ...on(['integrations', 'apply-install', 'prev-integrations', 'next-integrations'], async ({ spaces, channel, panel, key, nav, save, show }, action) => {
    const { reader, name, path } = channel;
    if (action === 'apply-install') {
      const draft = panel.installation;
      if (!draft || draft.spec.channel !== path) throw new Error('Reopen the installation preview.');
      await spaces.install({ reader, name, spec: draft.spec, request: 'space-install:' + key, expected: draft.version });
    }
    const all = await spaces.integrationStatus({ reader, name, channel: path });
    const page = listPage(all, { size: 10, current: panel.page ?? 0, action, previous: 'prev-integrations', next: 'next-integrations' });
    const { token, rows } = choiceMenu('Inspect an installation', 'pick-integration',
      page.items.map(s => ({ id: s.key, label: s.key + ' · ' + (s.grant ?? 'Disabled') })),
      { state: { page: page.index }, save });
    rows.push(row(button('Add integration', 'install', token), channelButton(nav), ...page.buttons(token)));
    return show('Integrations in ' + channelLabel(path) + (all.length ? '' : '\nNo integrations configured.'), rows);
  })
];
