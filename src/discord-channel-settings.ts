import { escapeMarkdown } from 'discord.js';
import type { BoardSpaces } from './board-spaces.js';
import { checkInstallation } from './board-installations.js';
import { profileActor } from './board-profiles.js';
import { button, buttonsFor, channelButton, channelLabel, choiceMenu, listPage, on, panelValue, row, select, selectRows, type Rows } from './discord-space-controls.js';
import { compact } from './render.js';

const stamp = (ms: number, style: 'd' | 'R' = 'd') => '<t:' + Math.floor(ms / 1000) + ':' + style + '>';
const actorName = (id: string) => id.startsWith('discord:') ? '<@' + id.slice(8) + '>' : escapeMarkdown(id);
const snippet = (s: string, limit: number) => compact(escapeMarkdown(s), limit);
const archive = {
  'archive-preview': { archived: true, label: 'Archive channel', confirm: 'Confirm archive',
    note: 'History and files stay readable. New posts and uploads stop. A scheduled send attempted while archived ends its schedule. A pending send first processed after reopening can still run.' },
  'reopen-preview': { archived: false, label: 'Reopen channel', confirm: 'Confirm reopen',
    note: 'Members, agents and integrations with current grants can publish again. Schedules that already ended stay ended.' }
};

function linearPage(result: Awaited<ReturnType<BoardSpaces['linearRead']>>, target: string) {
  if (result.kind === 'issue') {
    const { issue, comments } = result;
    const text = [snippet(issue.description ?? '', 900), ...comments.map(c =>
      '**' + snippet(c.user?.name ?? 'Unknown', 60) + '** · ' + snippet(c.body, 180))].filter(Boolean).join('\n\n');
    return { choices: [], more: 'More comments', embed: { title: snippet(issue.identifier + ' · ' + issue.title, 245),
      description: text || 'No comments on this page.', url: issue.url } };
  }
  const choices = result.issues.map(i => ({ id: i.id, label: compact(i.identifier + ' · ' + i.title, 90) }));
  const text = result.issues.map(i =>
    '**' + snippet(i.identifier, 40) + '** · ' + snippet(i.title, 135) + ' · ' + snippet(i.state.name, 70)).join('\n');
  return { choices, more: 'More issues', embed: { title: 'Issues · ' + snippet(target, 160), description: text || 'No issues on this page.' } };
}

export const channelSettings = [
  ...on(['join-channel', 'leave-channel', 'submit-add-member', 'remove-member'], async ({ spaces, channel, item, value, nav, save, show }, action) => {
    const [reader, , path] = channel, actor = 'discord:' + reader.member;
    const selected = action === 'remove-member' ? item : action === 'submit-add-member' ? value('target').trim() : actor;
    const target = panelValue(selected, 'Select a channel member.').replace(/^\d{15,20}$/, 'discord:$&');
    const join = action === 'join-channel' || action === 'submit-add-member';
    const member = await spaces.memberChange(...channel, target, join);
    if (member.joined === join) throw Error(join ? 'Already a channel member.' : 'This person has already left.');
    const token = save({ memberChange: { target, join, version: member.version } });
    const change = join ? { verb: 'Add', prep: 'to', self: 'join', other: 'add' }
      : { verb: 'Remove', prep: 'from', self: 'leave', other: 'removal' };
    const prompt = change.verb + ' ' + escapeMarkdown(target) + ' ' + change.prep + ' the channel roster? Existing access grants still apply.';
    return show(escapeMarkdown(path) + '\n' + prompt, [row(
      button('Confirm ' + (target === actor ? change.self : change.other), 'apply-member', token), button('Back', 'members', nav))]);
  }),
  ...on(['members', 'more-members', 'member-audience', 'apply-member'], async ({ spaces, channel, panel, item, request, nav, save, show }, action) => {
    const [reader, , path] = channel, actor = 'discord:' + reader.member;
    if (action === 'apply-member') {
      const draft = panelValue(panel.memberChange, 'Open Members again.');
      await spaces.memberChange(...channel, draft.target, draft.join, { expected: draft.version, request });
    }
    const more = action === 'more-members';
    const group = action === 'member-audience' ? item : more ? panel.memberGroup : '';
    const list = await spaces.members(...channel, more ? panel.next : '', group);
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
    const members = list.items.map(m => actorName(m.actor) + (m.actor === actor ? ' (you)' : '') + ' · joined ' + stamp(m.addedAt));
    return show(escapeMarkdown(path) + ' · Members\n' + (members.join('\n') || 'No visible members.'), rows);
  }),
  ...on(['channel-info', 'archive-preview', 'reopen-preview', 'confirm-archive'], async ({ spaces, channel, nav, request, panel, save, show }, action) => {
    if (action === 'confirm-archive') {
      const change = panelValue(panel.archiveChange, 'Open Channel info again.');
      await spaces.changeArchive(...channel, change.revision, change.archived, request);
    }
    const info = await spaces.channelInfo(...channel);
    const title = channelLabel(channel[2]);
    const preview = info.archived ? 'reopen-preview' : 'archive-preview';
    if (action === 'archive-preview' || action === 'reopen-preview') {
      if (!info.canArchive || action !== preview) throw Error('Channel access or state changed. Reopen Channel info.');
      const change = archive[action];
      const token = save({ archiveChange: { revision: info.revision, archived: change.archived } });
      return show(title + '\n' + change.note, [row(button(change.confirm, 'confirm-archive', token), button('Back', 'channel-info', nav))]);
    }
    const buttons = buttonsFor(nav, ['Channel', 'latest'], ['Members', 'members'], ['My mentions', 'my-mentions'],
      ['Unread', 'unread'], [archive[preview].label, preview, info.canArchive]);
    const creator = info.createdBy ? escapeMarkdown(compact(info.createdBy, 120)) : 'Unknown';
    const lines = [title, (info.archived ? 'Archived · Read-only' : 'Open') + ' · Revision ' + info.revision,
      'Board operators can designate read-only agents to observe this channel, including its history and files.',
      'Created by ' + creator + (info.createdAt ? ' · ' + stamp(info.createdAt) : '')];
    if (info.changedAt) lines.push('Last changed by ' + escapeMarkdown(compact(info.changedBy!, 120)) + ' · ' + stamp(info.changedAt, 'R'));
    return show(lines.join('\n'), [row(...buttons)]);
  }),
  ...on(['access'], async ({ channel, rights, nav, show }) => show('Your rights · ' + rights.can.join(', '),
    [row(channelButton(nav), button('Channels', 'channels', nav))], [
      { title: 'Channel', description: channel[2] }, { title: 'Winning pattern', description: rights.pattern ?? 'none' }])),
  ...on(['submit-install'], async ({ spaces, channel: [reader, name, path], manager, value, nav, save, show }) => {
    if (!manager) throw Error('Manage permission is required.');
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
  ...on(['linear-mirror-settings', 'start-linear-mirror', 'stop-linear-mirror', 'retry-linear-mirror'],
    async ({ spaces, channel: [, name, path], contextReader, panel, manager, nav, save, show }, action) => {
      const linear = panel.linear;
      if (linear?.mirrorVersion === undefined) throw Error('Reopen the installation.');
      if (action !== 'linear-mirror-settings') {
        const change = { 'start-linear-mirror': 'start', 'stop-linear-mirror': 'stop', 'retry-linear-mirror': 'retry' } as const;
        await spaces.changeLinearMirror(contextReader, name, { key: linear.key, channel: path, grant: linear.grant }, linear.mirrorVersion, change[action]);
      }
      const spec = (await spaces.integrationStatus(contextReader, name, path)).find(s => s.key === linear.key);
      const mirror = spec?.linearMirror;
      if (!mirror || spec.grant !== linear.grant || !manager) throw Error('Reopen the installation.');
      const token = save({ linear: { ...linear, mirrorVersion: mirror.version } });
      const toggle = mirror.enabled ? button('Stop mirroring', 'stop-linear-mirror', token) : button('Start mirroring', 'start-linear-mirror', token);
      const controls = row(toggle, ...buttonsFor(token, ['Retry failed deliveries', 'retry-linear-mirror', !!(mirror.enabled && mirror.counts.failed)],
        ['Refresh', 'linear-mirror-settings']), button('Integrations', 'integrations', nav));
      const title = mirror.enabled ? 'Mirroring to ' + compact(path, 180) : 'Mirror Linear into ' + compact(path, 180) + '?';
      const lines = ['Issue descriptions and comments from the configured team will be visible to everyone with access to this Board channel. Local replies stay on the Board.',
        'Team: `' + mirror.teamId + '`', 'Workspace: `' + mirror.organizationId + '`', 'Webhook path: `' + mirror.endpoint + '`'];
      if (!mirror.online) lines.push('Listener offline. The host is retrying.');
      const counts = Object.entries(mirror.counts).map(([state, n]) => state + ' ' + n);
      if (counts.length) lines.push(counts.join(' · '));
      return show('Linear mirror', [controls], [{ title, description: lines.join('\n') }]);
    }),
  ...on(['submit-linear-source', 'next-linear', 'pick-linear-issue'], async ({ spaces, channel: [, name, path], contextReader, panel, item, value, nav, save, show, jsonFile }, action) => {
    const linear = panel.linear;
    const target = action === 'submit-linear-source' ? value('target') : action === 'pick-linear-issue' ? item : linear?.target;
    if (!linear || !target) throw Error('Reopen the Linear installation.');
    const result = await spaces.linearRead(contextReader, name, { key: linear.key, grant: linear.grant, channel: path },
      target, action === 'next-linear' ? linear.cursor : undefined);
    const page = linearPage(result, target);
    const { token, rows } = choiceMenu('Open a Linear issue', 'pick-linear-issue', page.choices,
      { linear: { ...linear, target, cursor: result.next ?? undefined } }, save);
    rows.push(row(...buttonsFor(token, [page.more, 'next-linear', !!result.next], ['Read another', 'linear-source']), button('Integrations', 'integrations', nav)));
    const { next, ...details } = result;
    return show('Linear', rows, [page.embed], [jsonFile('linear-source.json', details)]);
  }),
  ...on(['pick-integration'], async ({ spaces, channel, manager, item, nav, save, show, jsonFile }) => {
    const all = await spaces.integrationStatus(...channel);
    const spec = panelValue(all.find(s => s.key === item), 'Refresh the integration list.');
    const file = jsonFile(spec.key + '.json', spec);
    const controls = [];
    if (manager && spec.grant) {
      const linear = { key: spec.key, grant: spec.grant };
      if (spec.linearSource) controls.push(button('Read Linear source', 'linear-source', save({ linear })));
      if (spec.linearMirror) controls.push(button('Linear mirror', 'linear-mirror-settings', save({ linear: { ...linear, mirrorVersion: spec.linearMirror.version } })));
    }
    controls.push(...buttonsFor(nav, ['Integrations', 'integrations'], ['Manage grants', 'grants']));
    return show(escapeMarkdown(spec.key) + (spec.grant ? ' · Enabled' : ' · Disabled'), [row(...controls)], [], [file]);
  }),
  ...on(['integrations', 'apply-install', 'prev-integrations', 'next-integrations'], async ({ spaces, channel, panel, key, nav, save, show }, action) => {
    const [reader, name, path] = channel;
    if (action === 'apply-install') {
      const draft = panel.installation;
      if (!draft || draft.spec.channel !== path) throw Error('Reopen the installation preview.');
      await spaces.install(reader, name, draft.spec, 'space-install:' + key, draft.version);
    }
    const all = await spaces.integrationStatus(...channel);
    const page = listPage(all, 10, panel.page ?? 0, action, 'prev-integrations', 'next-integrations');
    const { token, rows } = choiceMenu('Inspect an installation', 'pick-integration',
      page.items.map(s => ({ id: s.key, label: s.key + ' · ' + (s.grant ?? 'Disabled') })),
      { page: page.index }, save);
    rows.push(row(button('Add integration', 'install', token), channelButton(nav), ...page.buttons(token)));
    return show('Integrations in ' + channelLabel(path) + (all.length ? '' : '\nNo integrations configured.'), rows);
  })
];
