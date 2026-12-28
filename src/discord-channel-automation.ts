import { escapeMarkdown, type APIEmbed } from 'discord.js';
import { boardPrincipal } from './board-authority.js';
import { postingRule, type PostingRule } from './board-posting-rules.js';
import { repeatInterval, scheduleDraft } from './board-schedule-form.js';
import { watchSpec, type WatchSpec } from './board-watchers.js';
import { button, buttonsFor, choiceMenu, listPage, panelValue, row, selectRows, on, channelButton, channelLabel, type ChannelView } from './discord-space-controls.js';
import { compact } from './render.js';

const timestamp = (iso: string) => '<t:' + Math.floor(Date.parse(iso) / 1000) + ':F>';
const delivery = (noSync: boolean) => noSync ? 'Board only' : 'eligible for configured sync';
const embed = (title: string, description: string): APIEmbed => ({ title, description });
const describeRule = (rule: PostingRule) => [
  '`' + rule.id + '`', rule.source, 'prefix ' + escapeMarkdown(JSON.stringify(rule.prefix)), rule.action,
  ...(rule.value ? [escapeMarkdown(rule.value)] : [])
].join(' · ');
const trigger = (spec: WatchSpec, location = '') => spec.event + location + (spec.label ? ' · ' + escapeMarkdown(spec.label) : '');

const rulesButton = (nav: string) => button('Posting rules', 'rules', nav);
type Context = Parameters<ChannelView>[0];
type Schedule = Awaited<ReturnType<Context['spaces']['schedules']>>[number];

async function watcherGeneration({ spaces, channel, panel, item }: Context, action: string) {
  if (action === 'apply-watcher') {
    const { spec, expected, request } = panelValue(panel.watchPreview, 'Reopen the watcher preview.');
    return (await spaces.installWatcher({ ...channel, input: spec, expected, request })).generation;
  }
  const generation = action === 'pick-watcher' ? item : panel.watcher;
  if (!generation) throw new Error('Reopen the watcher.');
  return generation;
}

/** Applies a confirmed stop or reminder and returns the notice to show beside the watcher state. */
async function watcherChange({ spaces, channel, panel }: Context, action: string, generation: string) {
  if (action === 'apply-stop-watcher') await spaces.stopWatcher({ ...channel, gen: generation });
  if (action !== 'apply-wake-watcher') return '';
  const { delay, text, request } = panelValue(panel.reminder, 'Reopen the reminder preview.');
  const wake = await spaces.remindWatcher({ ...channel, gen: generation, delay, text, request });
  return ' · Reminder ' + wake.id;
}

async function wakePreview({ channel, value, request, save, show }: Context,
  { generation, id, goBack }: { generation: string; id: string; goBack: ReturnType<typeof button> }) {
  const delay = value('delay'); const text = value('body');
  const { path } = channel;
  const preview = scheduleDraft({ text, first: delay, repeat: '', end: '', delivery: 'board' });
  if (!/^\d+(?:\.\d+)?[smhd]$/.test(delay)) throw new Error('Use a relative delay such as 30m.');
  const confirm = save({ watcher: generation, reminder: { delay, text, request: 'wake:' + request } });
  return show('Confirm reminder for `' + id + '`', [row(button('Schedule reminder', 'apply-wake-watcher', confirm), goBack)], [
    embed('Board-only post in ' + compact(path, 180), compact(escapeMarkdown(preview.text), 3500)),
    embed('When', delay + ' after confirmation. The watcher can respond to its own scheduled post.')
  ]);
}

async function scheduleId({ spaces, channel, panel, item, key }: Context, action: string) {
  if (action === 'pick-schedule') return item;
  if (action !== 'confirm-schedule') return panel.scheduleId;
  const draft = panelValue(panel.scheduleDraft, 'Reopen the schedule preview.');
  return (await spaces.schedule({ ...channel, re: panel.message, draft, request: 'space-schedule:' + key })).id;
}

function scheduleButtons({ channel, rights }: Context, schedule: Schedule, { action, token }: { action: string; token: string }) {
  const { reader } = channel;
  const canCancel = rights.can.includes('manage') || (rights.can.includes('post') && schedule.by.actor === boardPrincipal('discord:' + reader.member));
  const buttons = [button('Schedules', 'schedules', token)];
  if (schedule.state === 'pending' && canCancel) {buttons.unshift(action === 'cancel-schedule'
    ? button('Confirm cancellation', 'apply-cancel-schedule', token) : button('Cancel schedule', 'cancel-schedule', token));}
  return buttons;
}

function scheduleTiming(schedule: Schedule) {
  const until = schedule.until ? ' · until ' + timestamp(schedule.until) : schedule.times ? ' · ' + schedule.times + ' sends' : '';
  const first = schedule.next ? 'Next ' + timestamp(schedule.next) : 'First ' + timestamp(schedule.first);
  return [first, schedule.every ? 'every ' + repeatInterval(schedule.every) + until : 'once', schedule.sent + ' sent'];
}

// Schedules recorded before authors carried a display name fall back to the principal.
const authorName = (author: { name?: string | null }, actor: string) => author.name ?? actor;

export const channelAutomations = [
  ...on(['submit-new-watcher'], async ({ spaces, channel, value, request, nav, save, show }) => {
    const spec = watchSpec({
      id: value('id').trim(), event: value('event').trim(), label: value('label').trim(), reply: value('reply')
    });
    const preview = await spaces.previewWatcher({ ...channel, input: spec });
    const token = save({ watchPreview: { spec, expected: preview.expected, request: 'watch:' + request } });
    return show('Preview watcher `' + spec.id + '`', [row(button('Enable watcher', 'apply-watcher', token), button('Watchers', 'watchers', nav))], [
      embed('Trigger', trigger(spec, ' in ' + channelLabel(channel.path)) + '. ' + preview.sample.length + ' matching events in the recent sample.'),
      embed('Reply in the same thread · Board only', escapeMarkdown(spec.reply)),
      embed('Access and delivery', 'Uses a dedicated profile with read, post and label rights in this channel. Starts with future events. Stops a repeated watcher, a fifth step, or a ninth reply to one event.')
    ]);
  }),
  ...on(['watchers', 'more-watchers'], async ({ spaces, channel, rights, cursorFor, nav, save, show }, action) => {
    const older = action === 'more-watchers';
    const page = await spaces.listWatchers({ ...channel, before: cursorFor('more-watchers') });
    const { token, rows } = choiceMenu('Inspect a watcher', 'pick-watcher',
      page.items.map(w => ({ id: w.generation, label: w.spec.id + ' · ' + w.state + ' · ' + w.generation.slice(0, 8) })),
      { state: {}, save, next: page.next });
    rows.push(row(...buttonsFor(token, ['Add watcher', 'new-watcher', !rights.archived]), channelButton(nav),
      ...buttonsFor(token, ['More watchers', 'more-watchers', !!page.next], ['Newest', 'watchers', older])));
    return show('Watchers · ' + channelLabel(channel.path) + (page.items.length ? '' : ' · No watchers configured.'), rows);
  }),
  ...on([
    'inspect-watcher', 'pick-watcher', 'older-effects', 'apply-watcher', 'stop-watcher',
    'apply-stop-watcher', 'submit-wake-watcher', 'apply-wake-watcher'
  ], async (ctx, action) => {
    const { spaces, channel, rights, cursorFor, nav, save, show } = ctx;
    const generation = await watcherGeneration(ctx, action);
    const notice = await watcherChange(ctx, action, generation);
    const w = await spaces.inspectWatcher({ ...channel, gen: generation, before: cursorFor('older-effects') });
    const token = save({ watcher: generation, next: w.next ?? undefined });
    const goBack = button('Back', 'inspect-watcher', token);
    if (action === 'submit-wake-watcher') return wakePreview(ctx, { generation, id: w.spec.id, goBack });
    if (action === 'stop-watcher') {return show('Stop `' + w.spec.id + '` and withdraw its channel grant?', [
      row(button('Confirm stop', 'apply-stop-watcher', token), goBack)
    ]);}
    const buttons = row(...buttonsFor(token,
      ['Schedule a reminder', 'wake-watcher', !rights.archived && w.state === 'active' && w.spec.event === 'message.posted'],
      ['Refresh', 'inspect-watcher']), button('Watchers', 'watchers', nav),
      ...buttonsFor(token, ['Stop watcher', 'stop-watcher', w.state !== 'stopped'], ['Older matches', 'older-effects', !!w.next]));
    const effects = w.effects.map(e => e.state + ' · message ' + e.source + (e.message ? ' → ' + e.message : '') +
      ' · ' + compact(e.reason ? escapeMarkdown(e.reason) : e.chain.join(' → '), 96));
    return show('`' + w.spec.id + '` · ' + w.state + notice, [buttons], [
      embed('Trigger and reply', trigger(w.spec) + '\n' + compact(escapeMarkdown(w.spec.reply), 3000)),
      embed('Recent matches', effects.join('\n') || 'No matches yet.'),
      ...(w.detail ? [embed('Status', escapeMarkdown(w.detail))] : [])
    ]);
  }),
  ...on(['submit-rule', 'remove-rule'], async ({ spaces, channel, item, value, request, nav, save, show }, action) => {
    const change = postingRule(action === 'remove-rule' ? { id: item, action: 'remove' } : {
      id: value('id').trim(), source: value('source').trim(), prefix: value('prefix'), action: value('action').trim(), value: value('value')
    });
    const preview = await spaces.previewRule({ ...channel, input: change });
    const token = save({ rulePreview: { change, version: preview.version, request: 'posting-rule:' + request } });
    const matches = preview.samples.filter(s => s.matched.length);
    const summary = `Treated ${preview.samples.length} visible messages as new ${preview.source} posts. ` +
      `The proposed rules matched ${matches.length} and would decline ${matches.filter(s => s.rejected).length}.` +
      (matches.length ? ' Matched message IDs: ' + matches.map(s => s.id).join(', ') + '.' : '');
    return show('Preview posting rules for ' + channelLabel(channel.path), [row(
      ...buttonsFor(token, ['Apply this change', 'apply-rule'], ['Try a message', 'rule-sample']), button('Back', 'rules', nav)
    )], [
      embed('Change to revision ' + preview.version, change.action === 'remove' ? 'Remove `' + change.id + '`.' : describeRule(change)),
      ...(preview.previous ? [embed('Current rule', describeRule(preview.previous))] : []),
      embed('Preview using recent messages', summary),
      embed('Order after applying', preview.rules.map(r => r.id).join(' → ') || 'No posting rules.')
    ]);
  }),
  ...on(['submit-rule-sample'], async ({ spaces, channel, panel, value, nav, save, show }) => {
    const draft = panel.rulePreview;
    const result = await spaces.testRules({ ...channel, source: value('source'), kind: value('kind'), text: value('body'), proposed: draft?.change, expected: draft?.version });
    const token = save({ rulePreview: draft });
    const controls = row(...buttonsFor(token, ['Apply this change', 'apply-rule', !!draft], ['Try another', 'rule-sample']), rulesButton(nav));
    return show('Sample result · ' + (result.rejection ? 'Declined' : 'Accepted'), [controls], [
      embed(result.rejection ? 'Author receives' : 'Resulting text', compact(escapeMarkdown(result.rejection ?? result.text), 3000)),
      embed('Matched rules', result.matched.join(' → ') || 'None'),
      ...(Object.keys(result.labels).length ? [embed('Labels to add', compact(escapeMarkdown(JSON.stringify(result.labels)), 1000))] : [])
    ]);
  }),
  ...on(['rules', 'apply-rule', 'rule-history'], async ({ spaces, channel, panel, nav, save, show }, action) => {
    let applied = '';
    if (action === 'apply-rule') {
      const draft = panelValue(panel.rulePreview, 'Reopen the rule preview.');
      const result = await spaces.applyRule({ ...channel, version: draft.version, input: draft.change, request: draft.request });
      applied = ' · Saved revision ' + result.version;
    }
    const current = await spaces.rules(channel);
    const choices = current.rules.map(r => r.id);
    const token = save({ choices });
    if (action === 'rule-history') {
      const changes = current.history.map(h => [`Revision ${h.version}`, h.change.action + ' `' + h.change.id + '`',
        escapeMarkdown(h.actor), `<t:${Math.floor(h.changedAt / 1000)}:R>`].join(' · '));
      return show('Posting rule history', [row(rulesButton(nav))], [{ description: changes.join('\n') || 'No changes yet.' }]);
    }
    const controls = row(...buttonsFor(token, ['Add or replace rule', 'rule'], ['Try a message', 'rule-sample'], ['History', 'rule-history']), channelButton(nav));
    return show('Posting rules · ' + channelLabel(channel.path) + ' · revision ' + current.version + applied,
      [controls, ...selectRows('Preview removing a rule', 'remove-rule', token, choices)],
      [{ description: current.rules.map(r => compact(describeRule(r), 230)).join('\n') || 'No posting rules in this channel.' }]);
  }),
  ...on(['submit-schedule'], async ({ spaces, channel, rights, panel, value, save, show }) => {
    if (!rights.can.includes('post')) throw new Error('Posting permission is required.');
    if (panel.message) await spaces.message({ ...channel, id: panel.message });
    const { reader } = channel;
    const draft = scheduleDraft({
      text: value('body'), first: value('first').trim(), repeat: value('every').trim(),
      end: value('end').trim(), delivery: value('delivery').trim().toLowerCase()
    });
    const token = save({ message: panel.message, scheduleDraft: draft });
    const destination = channelLabel(channel.path) + (panel.message ? ' · reply in thread of #' + panel.message : ' · new thread');
    const end = draft.times ? draft.times + ' sends'
      : draft.for ? 'for ' + draft.for : draft.until ? 'until ' + timestamp(draft.until) : 'until canceled';
    const timing = [timestamp(draft.at), draft.every ? `every ${draft.every} · ${end}` : 'once', delivery(draft.noSync), `by <@${reader.member}>`];
    return show('Confirm scheduled message', [row(...buttonsFor(token, ['Confirm schedule', 'confirm-schedule'], ['Back', 'schedules']))], [
      embed(destination, compact(draft.text, 3800)), embed('Delivery', timing.join(' · '))
    ]);
  }),
  ...on(['pick-schedule', 'confirm-schedule', 'apply-cancel-schedule', 'cancel-schedule'], async (ctx, action) => {
    const { spaces, channel, panel, save, show } = ctx;
    const id = await scheduleId(ctx, action);
    if (action === 'apply-cancel-schedule') await spaces.cancelSchedule({ ...channel, id: panelValue(id, 'Reopen the schedule.') });
    const schedule = (await spaces.schedules({ ...channel, re: panel.message, all: true })).find(s => s.id === id);
    if (!schedule) throw new Error('This schedule is unavailable.');
    const token = save({ message: panel.message, scheduleId: schedule.id, ended: panel.ended });
    const place = '`' + compact(schedule.channel, 300) + '`' + (schedule.re ? ' · thread #' + schedule.re : ' · new thread');
    return show('Schedule ' + schedule.id + ' · ' + (schedule.canceled?.reason ?? schedule.state), [row(...scheduleButtons(ctx, schedule, { action, token }))], [
      embed(place, compact(schedule.text || '(attachment)', 3600)), embed('Timing', scheduleTiming(schedule).join(' · ')),
      embed('Author and delivery', compact(authorName(schedule.author, schedule.by.actor), 180) + ' · ' + delivery(schedule.noSync))
    ]);
  }),
  ...on(['schedules', 'toggle-ended', 'prev-schedules', 'next-schedules'], async ({ spaces, channel, rights, panel, nav, save, show }, action) => {
    const ended = action === 'toggle-ended' ? !panel.ended : !!panel.ended;
    const entries = await spaces.schedules({ ...channel, re: panel.message, all: ended });
    const current = action === 'schedules' || action === 'toggle-ended' ? 0 : panel.page ?? 0;
    const page = listPage(entries, { size: 10, current, action, previous: 'prev-schedules', next: 'next-schedules' });
    const { token, rows } = choiceMenu('Inspect a schedule', 'pick-schedule',
      page.items.map(s => ({ id: s.id, label: s.id + ' · ' + s.state + ' · ' + compact(s.text || '(attachment)', 65) })),
      { state: { message: panel.message, ended, page: page.index }, save });
    rows.push(row(...buttonsFor(token, ['Schedule a message', 'schedule', !rights.archived && rights.can.includes('post')],
      [ended ? 'Pending only' : 'Include ended', 'toggle-ended']), channelButton(nav), ...page.buttons(token)));
    return show((panel.message ? 'Thread schedules' : 'Channel schedules') +
      (entries.length ? '' : '\nNo ' + (ended ? '' : 'pending ') + 'schedules.'), rows);
  })
];
