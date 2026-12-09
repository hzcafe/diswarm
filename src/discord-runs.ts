import { taskEnded } from './board.js';
import { threadIn, autocompleteWithin } from './discord-board-interaction.js';
import { selectRow, textModal, actionRow, discordButton, pageButtons, textInput, type ControlRows } from './components.js';
import { pageOf } from './pagination.js';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
  TextInputStyle,
  type AutocompleteInteraction,
  type InteractionEditReplyOptions,
  type ModalSubmitInteraction,
  type StringSelectMenuInteraction,
  escapeMarkdown,
  type ButtonInteraction,
  type ChatInputCommandInteraction
} from 'discord.js';
import { runLimits, usd } from './run-budgets.js';
import { ReplyConflict } from './board-reply-tip.js';
import { compact, countLabel } from './render.js';
import { type Config } from './config.js';
import type { RunStart, SwarmRuns } from './swarm-runs.js';
import { workerModelChoice } from './models.js';

export { runCommands } from './discord-commands.js';
function reportFiles(id: string, report: string) {
  const limit = 6 * 1024 * 1024;
  const bytes = Buffer.from(report);
  const parts: Buffer[] = [];
  for (let start = 0; start < bytes.length;) {
    let end = Math.min(start + limit, bytes.length);
    if (end < bytes.length) end = bytes.lastIndexOf(10, end - 1) + 1;
    if (end <= start) throw new Error('A review report line exceeds the attachment size limit.');
    parts.push(bytes.subarray(start, end));
    start = end;
  }
  return parts.map((attachment, i) => ({
    attachment, name: 'review-' + id + (parts.length > 1 ? '-' + (i + 1) : '') + '.txt'
  }));
}
function guidanceModal(run: string, position: number, after: number, title: string, text?: string) {
  const field = textInput('note', 'Publish guidance in the selected task post', 1500, TextInputStyle.Paragraph);
  if (text) field.setValue(text);
  return textModal(['dx', 'run', 'note', run, position, after].join(':'), 'Guide · ' + compact(title, 37), field);
}

export async function autocompleteRun(input: AutocompleteInteraction, runs: SwarmRuns | undefined, config: Config) {
  return autocompleteWithin(input, 1800, async () => {
    if (!runs || !['diswarm', 'codex'].includes(input.commandName) || input.guildId !== config.guildId ||
      !config.boardForumId || !threadIn(input.channel, config.boardForumId) ||
      input.options.getSubcommandGroup(false) !== 'run' || !['plan', 'start', 'review'].includes(input.options.getSubcommand()))
      return [];
    const focused = input.options.getFocused(true);
    return runs.modelChoices(input.user.id, input.channelId!, focused.name, String(focused.value), input.options.getString('model'));
  });
}

export async function interactRun(
  input: ChatInputCommandInteraction | ButtonInteraction | StringSelectMenuInteraction | ModalSubmitInteraction,
  runs: SwarmRuns | undefined,
  config: Config,
  sessionAccess: (member: string, channel: string, mode?: 'read' | 'write') => Promise<boolean>
) {
  const member = input.user.id,
    channel = input.channelId!;
  const hidden = { flags: MessageFlags.Ephemeral as const, allowedMentions: { parse: [] as never[] } };
  const reply = (content: string, extra: Pick<InteractionEditReplyOptions, 'components' | 'files'> = {}) =>
    input.editReply({ content, allowedMentions: { parse: [] }, ...extra });
  try {
    if (
      !runs ||
      !config.boardForumId ||
      input.guildId !== config.guildId ||
      !config.allowedUserIds.includes(member) ||
      !threadIn(input.channel, config.boardForumId)
    )
      throw new Error('Open run controls in the original adopted forum post.');
    const slash = input.isChatInputCommand();
    const [, , control, run, offset, tip] = slash ? [] : input.customId.split(':');
    if (!slash && input.isStringSelectMenu()) {
      if (control === 'steer' && run && input.values.length === 1) {
        const form = runs.openSteer(member, channel, run, input.values[0]!);
        const field = textInput(
          'instruction',
          'Instruction for this active worker session',
          2000,
          TextInputStyle.Paragraph
        );
        await input.showModal(
          textModal('dx:run:send-steer:' + form, 'Steer selected turn', field)
        );
        return;
      }
      const position = input.values[0];
      if (control !== 'guide' || !run || !position || !/^\d{1,2}$/.test(position))
        throw new Error('Choose a task from the run panel.');
      const target = await runs.openGuidance(member, channel, run, Number(position));
      await input.showModal(guidanceModal(run, Number(position), target.after, target.title));
      return;
    }
    if (!slash && input.isButton() && input.customId.startsWith('dx:run:draft:')) {
      const draft = await runs.guidanceDraft(member, channel, input.customId.slice('dx:run:draft:'.length));
      await input.showModal(guidanceModal(draft.run, draft.position, draft.after, draft.title, draft.text));
      return;
    }
    if (!slash && input.isModalSubmit()) {
      await input.deferReply(hidden);
      if (control === 'send-steer' && run) {
        const outcome = await runs.steer(
          member,
          input.user.username ?? member,
          channel,
          run,
          input.id,
          input.fields.getTextInputValue('instruction'),
          sessionAccess
        );
        const content =
          outcome === 'Accepted'
            ? 'Codex accepted the instruction for the selected worker turn.'
            : outcome === 'Rejected'
              ? 'Codex rejected the instruction for the selected worker turn.'
              : 'Delivery is unconfirmed. Diswarm will check for acknowledgement in the original turn.';
        await reply(content);
        return;
      }
      if (control !== 'note' || !run || !offset || !/^\d{1,2}$/.test(offset) || !tip || !/^\d+$/.test(tip))
        throw new Error('Open Add guidance again.');
      const text = input.fields.getTextInputValue('note');
      try {
        const receipt = await runs.guide(member, channel, run, Number(offset), Number(tip), input.id, text);
        await reply(`Guidance recorded at task entry ${receipt.seq}. Each worker reads the guidance present when it takes the task.`);
      } catch (error) {
        if (!(error instanceof ReplyConflict)) throw error;
        const saved = await runs.preserveGuidance(member, channel, run, Number(offset), text);
        const retry = discordButton('dx:run:draft:' + saved.token, 'Review saved guidance', ButtonStyle.Primary);
        const current = saved.latest ? compact(escapeMarkdown(saved.latest), 600) : 'Open the task post for details.';
        await reply('The task discussion changed at entry ' + saved.after + '. Your draft is saved.\n' + current,
          { components: [actionRow(retry)] });
      }
      return;
    }
    // A public card opens a personal view. Later button clicks edit that private panel.
    if (input.isButton() && input.message.flags?.has(MessageFlags.Ephemeral)) await input.deferUpdate();
    else await input.deferReply(hidden);
    const action = slash ? input.options.getSubcommand() : control;
    if (action === 'report') {
      const id = slash ? input.options.getString('id', true) : run!;
      const report = await runs.readReview(member, channel, id);
      await reply('Review report', { components: [], files: reportFiles(id, report) });
      return;
    }
    if (slash && action === 'invite') {
      const required = (name: string) => input.options.getString(name, true);
      const invitation = await runs.invite(member, channel, required('id'), required('task'), required('agent'), input.id);
      await reply('Invitation ' + invitation + ' is available in **Join run** for this task.');
      return;
    }
    if (control === 'accept' || control === 'withdraw') {
      await runs.participation.manage(member, channel, run!, control === 'accept' ? 'accept' : 'revoke');
      await reply(control === 'accept' ? 'Invitation accepted. Your enrolled worker can now list this task.' : 'Invitation withdrawn.',
        { components: [] });
      return;
    }
    if (action === 'join') {
      const id = slash ? input.options.getString('id', true) : run!;
      const invites = await runs.participation.invitations(member, channel, id);
      const page = pageOf(invites, 4, Number(offset) || 0);
      const rows: ActionRowBuilder<ButtonBuilder>[] = [];
      const lines = ['**Join run**'];
      if (!invites.length) lines.push('You have no available invitations in this post.');
      else
        lines.push(
          'Accept to share the registered repository, task discussion and reviewed prerequisites with this enrollment. It can submit a patch for independent review.',
          'List accepted tasks on the host with `diswarm board run-work list ' + id + ' --credential-file PATH`.'
        );
      for (const i of page.items) {
        const decision = i.accepted ? 'Accepted' : 'Awaiting owner';
        lines.push(`${compact(escapeMarkdown(i.title), 75)} · ${i.author} · launcher <@${i.launcher}>`,
          'Task `' + i.task + '` · agent `' + i.agent + '` · ' + decision);
        const row = new ActionRowBuilder<ButtonBuilder>();
        const shortId = i.task.slice(0, 8);
        if (!i.accepted && i.owner === member)
          row.addComponents(discordButton('dx:run:accept:' + i.id, 'Accept · ' + shortId, ButtonStyle.Primary));
        row.addComponents(discordButton('dx:run:withdraw:' + i.id, 'Withdraw · ' + shortId));
        rows.push(row);
      }
      const navigation = pageButtons(page.index, page.more, (label, n) => discordButton('dx:run:join:' + id + ':' + n, label));
      if (navigation.length) rows.push(actionRow(...navigation));
      await reply(lines.join('\n'), { components: rows });
      return;
    }
    let id: string | undefined,
      page = 0,
      confirm = false;
    if (slash) {
      const tasks = () =>
        (input.options.getString('tasks') ?? '')
          .trim()
          .split(/[\s,]+/)
          .filter(Boolean);
      if (action === 'start' || action === 'plan' || action === 'review') {
        const model = input.options.getString('model'),
          effort = input.options.getString('effort');
        if (effort && !model) throw new Error('Choose a model before selecting its reasoning effort.');
        const publish = () => input.options.getString('publish') ?? undefined;
        const start: RunStart = action === 'review' ? { mode: action } : action === 'plan'
          ? { mode: action, publish: publish() }
          : { mode: action, tasks: tasks(), agent: input.options.getString('agent') ?? undefined, publish: publish() };
        id = await runs.start(member, input.id, channel, start, {
          slots: input.options.getInteger('workers') ?? undefined,
          minutes: input.options.getInteger('minutes') ?? undefined,
          limits: runLimits(input.options.getInteger('budget-tokens'), input.options.getString('budget-usd')),
          workerModel: model ? workerModelChoice(model, effort ?? undefined) : undefined
        });
      } else if (action === 'area') {
        id = input.options.getString('id', true);
        await runs.addReviewArea(
          member,
          input.id,
          channel,
          id,
          input.options.getString('path', true),
          input.options.getString('focus', true)
        );
      } else if (action === 'add') {
        id = input.options.getString('id', true);
        await runs.add(member, input.id, channel, id, tasks());
      } else if (action === 'status') id = input.options.getString('id') ?? undefined;
      else throw new Error('Unknown run command.');
    } else {
      const selected = offset ?? '0';
      if (!run || !/^\d{1,3}$/.test(selected) || !['view', 'ask', 'stop'].includes(control ?? ''))
        throw new Error('Open the run card again.');
      id = run;
      page = Number(selected);
      confirm = action === 'ask';
      if (action === 'stop') await runs.stop(member, channel, id);
    }
    const view = await runs.view(member, channel, id, page, sessionAccess);
    const button = (action: string, title: string, offset = view.page, style = ButtonStyle.Secondary) =>
      discordButton(['dx', 'run', action, view.id, offset].join(':'), title, style);
    const buttons = new ActionRowBuilder<ButtonBuilder>();
    const lines = [
      '**' + view.scenario + ' run** · ' + view.status,
      compact(escapeMarkdown(view.objective), 360),
      escapeMarkdown(view.repository) + ' @ `' + view.revision.slice(0, 12) + '` · ' +
        countLabel(view.slots, 'worker slot') + ' · <t:' + Math.floor(view.deadline / 1000) + ':R>'
    ];
    if (view.workerModel) lines.push('Requested model · '+escapeMarkdown(view.workerModel.model)+(view.workerModel.effort ? ' · '+escapeMarkdown(view.workerModel.effort) : ''));
    if (view.budget) {
      const b = view.budget;
      lines.push('Run budget · measurements from visible worker turns');
      const metric = (label: string, limit: number | null, used: number, measured: number,
        format: (amount: number) => string, note = '') => {
        if (limit === null) return;
        const amount = measured ? format(used) : 'unreported';
        const over = used > limit ? ' · ' + format(used - limit) + ' over' : '';
        lines.push(`${label} · ${amount} / ${format(limit)} · ${measured}/${b.workers} measured${note}${over}`);
      };
      metric('Tokens', b.limits.tokens, b.tokens, b.tokenWorkers, n => n.toLocaleString('en-US'));
      metric('USD', b.limits.usdMicros, b.usdMicros, b.dollarWorkers, usd, b.estimated ? ' · includes estimated charges' : '');
      if (b.workers) lines.push(b.settled + '/' + b.workers + ' final readings');
    } else {
      const usage = view.measured ? `${view.tokens.toLocaleString('en-US')} tokens from ${view.measured}/${view.workers} workers on visible tasks` : 'unreported';
      lines.push('Session usage · ' + usage + ' · cost unreported');
      if (view.lastReport) lines.push(view.firstReport === view.lastReport
        ? `Last usage report <t:${view.lastReport}:R>`
        : `Oldest usage report <t:${view.firstReport}:R> · latest <t:${view.lastReport}:R>`);
    }
    if (view.publication) lines.push('GitHub · '+view.publication.repository+' → '+view.publication.base);
    if (view.reason) lines.push(view.reason);
    for (const t of view.tasks) {
      lines.push('<#' + t.channel + '> · ' + t.state + ' · ' + compact(escapeMarkdown(t.title), 100));
      if (t.pull) lines.push('[View pull request]('+t.pull+')');
      if (t.pendingPublication) lines.push(t.pendingPublication);
      if (t.sessions.length) lines.push(t.sessions.map((s) => s.role + ' · <#' + s.channel + '>').join(' · '));
    }
    if (confirm && view.canStop) {
      lines.push('Stop new launches and interrupt this run’s active workers?');
      buttons.addComponents(
        button('stop', 'Confirm stop', view.page, ButtonStyle.Danger),
        button('view', 'Keep running')
      );
    } else {
      buttons.addComponents(pageButtons(view.page, view.more, (label, n) => button('view', label, n)));
      buttons.addComponents(button('view', 'Refresh'));
      if (view.scenario === 'Pipeline' && !view.budget && !view.workerModel) buttons.addComponents(button('join', 'Join run'));
      if (view.scenario === 'Review' && view.status === 'Completed') buttons.addComponents(button('report', 'Read report'));
      if (view.canStop) buttons.addComponents(button('ask', 'Stop run', view.page, ButtonStyle.Danger));
    }
    const components: ControlRows = [buttons];
    if (view.canStop && !confirm) {
      const menu = (action: string, title: string, options: { label: string; description: string; value: string }[]) => {
        if (options.length) components.push(selectRow('dx:run:' + action + ':' + view.id, title, options));
      };
      menu('guide', 'Add guidance to a task', view.tasks.filter(task => !taskEnded(task.state)).map(task => ({
        label: compact(task.title || 'Task', 90), description: 'Task ' + task.task, value: String(task.position)
      })));
      menu('steer', 'Steer an active turn', view.tasks.flatMap(task => task.sessions.flatMap(session =>
        session.steer ? [{
          label: compact(session.role + ' · ' + (task.title || task.task), 95),
          description: 'Send to this active turn · ' + task.task, value: session.steer
        }] : [])));
    }
    await reply(lines.join('\n'), { components });
  } catch (error) {
    const content = (error as Error).message;
    if (input.deferred || input.replied)
      await reply(content, { components: [] });
    else await input.reply({ ...hidden, content });
  }
}
