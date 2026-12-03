import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
  ModalBuilder,
  StringSelectMenuBuilder,
  TextInputBuilder,
  TextInputStyle,
  type AutocompleteInteraction,
  type ModalSubmitInteraction,
  type StringSelectMenuInteraction,
  escapeMarkdown,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type SlashCommandSubcommandBuilder,
  type SlashCommandSubcommandGroupBuilder
} from 'discord.js';
import { runLimits, usd } from './run-budgets.js';
import { ReplyConflict } from './board-reply-tip.js';
import { compact } from './render.js';
import { pullRequestTarget, type Config, type PullRequestConfig } from './config.js';
import type { SwarmRuns } from './swarm-runs.js';

export function runCommands(g: SlashCommandSubcommandGroupBuilder, target?: PullRequestConfig) {
  const launchOptions = (sub: SlashCommandSubcommandBuilder) =>
    sub
      .addStringOption(o => o.setName('model').setDescription('Codex model for every worker in this run').setMaxLength(100).setAutocomplete(true))
      .addStringOption(o => o.setName('effort').setDescription('Reasoning effort for the chosen model').setMaxLength(100).setAutocomplete(true))
      .addIntegerOption((o) =>
        o
          .setName('budget-tokens')
          .setDescription('Stop when owned turns report this many tokens in total')
          .setMinValue(1)
      )
      .addStringOption((o) =>
        o
          .setName('budget-usd')
          .setDescription('Stop at this observed dollar amount on a priced Codex billing route')
          .setMaxLength(18)
      );
  const publication = (sub: SlashCommandSubcommandBuilder) =>
    target
      ? sub.addStringOption((o) =>
          o
            .setName('publish')
            .setDescription('Publish candidate branches, draft PRs and independent review comments to GitHub')
            .addChoices({
              name: compact(target.repository + ' → ' + target.baseBranch, 100),
              value: pullRequestTarget(target)
            })
        )
      : sub;
  return g
    .setName('run')
    .setDescription('Coordinate supervised work in an adopted forum post')
    .addSubcommand((c) =>
      launchOptions(c.setName('review').setDescription('Inspect a pinned repository with independent finders and verifiers')
        .addIntegerOption((o) => o.setName('workers').setDescription('Maximum simultaneous workers').setMinValue(1))
        .addIntegerOption((o) => o.setName('minutes').setDescription('Wall-clock limit for this review').setMinValue(1)))
    )
    .addSubcommand((c) =>
      c.setName('area').setDescription('Add a focused file or directory to an active Review')
        .addStringOption((o) => o.setName('id').setDescription('Run ID').setRequired(true))
        .addStringOption((o) => o.setName('path').setDescription('Tracked path at the registered revision').setRequired(true))
        .addStringOption((o) => o.setName('focus').setDescription('Question for the finder and verifier').setRequired(true).setMaxLength(500))
    )
    .addSubcommand((c) =>
      c.setName('report').setDescription('Read the verified findings from a completed Review')
        .addStringOption((o) => o.setName('id').setDescription('Run ID').setRequired(true))
    )
    .addSubcommand((c) =>
      launchOptions(publication(
        c
          .setName('plan')
          .setDescription('Plan this goal, publish each task in this forum, and run and review the changes')
          .addIntegerOption((o) => o.setName('workers').setDescription('Maximum simultaneous workers').setMinValue(1))
          .addIntegerOption((o) =>
            o.setName('minutes').setDescription('Wall-clock limit for the whole Pipeline').setMinValue(1)
          )
      ))
    )
    .addSubcommand((c) =>
      launchOptions(publication(
        c
          .setName('start')
          .setDescription('Start a Pipeline for this task or a supplied work plan with independent reviews')
          .addStringOption((o) =>
            o
              .setName('tasks')
              .setDescription('Adopted task IDs separated by spaces, defaults to this task')
              .setMaxLength(1900)
          )
          .addStringOption((o) =>
            o.setName('agent').setDescription('Offer an enrolled worker a repository checkout for the first task')
          )
          .addIntegerOption((o) =>
            o.setName('workers').setDescription('Maximum simultaneous workers in this run').setMinValue(1)
          )
          .addIntegerOption((o) =>
            o.setName('minutes').setDescription('Wall-clock limit for the entire run').setMinValue(1)
          )
      ))
    )
    .addSubcommand((c) =>
      c
        .setName('add')
        .setDescription('Add adopted tasks to your active Pipeline')
        .addStringOption((o) => o.setName('id').setDescription('Run ID from its card').setRequired(true))
        .addStringOption((o) =>
          o.setName('tasks').setDescription('Adopted task IDs separated by spaces').setMaxLength(1900).setRequired(true)
        )
    )
    .addSubcommand((c) =>
      c
        .setName('invite')
        .setDescription('Invite one enrolled worker to one planned task')
        .addStringOption((o) => o.setName('id').setDescription('Run ID').setRequired(true))
        .addStringOption((o) => o.setName('task').setDescription('Planned task ID').setRequired(true))
        .addStringOption((o) => o.setName('agent').setDescription('Worker enrollment ID').setRequired(true))
    )
    .addSubcommand((c) =>
      c
        .setName('join')
        .setDescription('View and manage your worker invitations for this run')
        .addStringOption((o) => o.setName('id').setDescription('Run ID').setRequired(true))
    )
    .addSubcommand((c) =>
      c
        .setName('status')
        .setDescription('Open the latest run in this post or a specific run')
        .addStringOption((o) => o.setName('id').setDescription('Run ID from its card'))
    );
}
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
  const field = new TextInputBuilder()
    .setCustomId('note')
    .setLabel('Publish guidance in the selected task post')
    .setStyle(TextInputStyle.Paragraph)
    .setMaxLength(1500)
    .setRequired(true);
  if (text) field.setValue(text);
  return new ModalBuilder()
    .setCustomId(['dx', 'run', 'note', run, position, after].join(':'))
    .setTitle('Guide · ' + compact(title, 37))
    .addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(field));
}

export async function autocompleteRun(input: AutocompleteInteraction, runs: SwarmRuns | undefined, config: Config) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let choices: { name: string; value: string }[] = [];
  try {
    if (
      runs &&
      ['diswarm', 'codex'].includes(input.commandName) &&
      input.guildId === config.guildId &&
      config.boardForumId &&
      input.channel?.isThread() &&
      input.channel.parentId === config.boardForumId &&
      input.options.getSubcommandGroup(false) === 'run' &&
      ['plan', 'start', 'review'].includes(input.options.getSubcommand())
    ) {
      const focused = input.options.getFocused(true);
      choices = await Promise.race([
        runs.modelChoices(
          input.user.id,
          input.channelId!,
          focused.name,
          String(focused.value),
          input.options.getString('model')
        ),
        new Promise<[]>((resolve) => {
          timer = setTimeout(() => resolve([]), 1800);
        })
      ]);
    }
  } catch {
    // A disconnected daemon can supply suggestions again on the next keystroke.
  } finally {
    clearTimeout(timer);
  }
  await input.respond(choices);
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
  try {
    if (
      !runs ||
      !config.boardForumId ||
      input.guildId !== config.guildId ||
      !config.allowedUserIds.includes(member) ||
      !input.channel?.isThread() ||
      input.channel.parentId !== config.boardForumId
    )
      throw new Error('Open run controls in the original adopted forum post.');
    if (!input.isChatInputCommand() && input.isStringSelectMenu()) {
      const [, , action, run] = input.customId.split(':');
      if (action === 'steer' && run && input.values.length === 1) {
        const form = runs.openSteer(member, channel, run, input.values[0]!);
        const field = new TextInputBuilder()
          .setCustomId('instruction')
          .setLabel('Instruction for this active worker session')
          .setStyle(TextInputStyle.Paragraph)
          .setRequired(true)
          .setMaxLength(2000);
        await input.showModal(
          new ModalBuilder()
            .setTitle('Steer selected turn')
            .setCustomId('dx:run:send-steer:' + form)
            .addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(field))
        );
        return;
      }
      const position = input.values[0];
      if (action !== 'guide' || !run || !position || !/^\d{1,2}$/.test(position))
        throw new Error('Choose a task from the run panel.');
      const target = await runs.openGuidance(member, channel, run, Number(position));
      await input.showModal(guidanceModal(run, Number(position), target.after, target.title));
      return;
    }
    if (!input.isChatInputCommand() && input.isButton() && input.customId.startsWith('dx:run:draft:')) {
      const draft = await runs.guidanceDraft(member, channel, input.customId.slice('dx:run:draft:'.length));
      await input.showModal(guidanceModal(draft.run, draft.position, draft.after, draft.title, draft.text));
      return;
    }
    if (!input.isChatInputCommand() && input.isModalSubmit()) {
      await input.deferReply(hidden);
      const [, , action, run, position, tip] = input.customId.split(':');
      if (action === 'send-steer' && run) {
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
        await input.editReply({ content, allowedMentions: { parse: [] } });
        return;
      }
      if (action !== 'note' || !run || !position || !/^\d{1,2}$/.test(position) || !tip || !/^\d+$/.test(tip))
        throw new Error('Open Add guidance again.');
      const text = input.fields.getTextInputValue('note');
      try {
        const receipt = await runs.guide(member, channel, run, Number(position), Number(tip), input.id, text);
        await input.editReply({
          content:
            'Guidance recorded at task entry ' +
            receipt.seq +
            '. Each worker reads the guidance present when it takes the task.',
          allowedMentions: { parse: [] }
        });
      } catch (error) {
        if (!(error instanceof ReplyConflict)) throw error;
        const saved = await runs.preserveGuidance(member, channel, run, Number(position), text);
        const retry = new ButtonBuilder()
          .setCustomId('dx:run:draft:' + saved.token)
          .setLabel('Review saved guidance')
          .setStyle(ButtonStyle.Primary);
        const current = saved.latest ? compact(escapeMarkdown(saved.latest), 600) : 'Open the task post for details.';
        await input.editReply({
          content: 'The task discussion changed at entry ' + saved.after + '. Your draft is saved.\n' + current,
          components: [new ActionRowBuilder<ButtonBuilder>().addComponents(retry)],
          allowedMentions: { parse: [] }
        });
      }
      return;
    }
    // A public card opens a personal view. Later button clicks edit that private panel.
    if (input.isButton() && input.message.flags?.has(MessageFlags.Ephemeral)) await input.deferUpdate();
    else await input.deferReply(hidden);
    const command = input.isChatInputCommand() ? input.options.getSubcommand() : undefined;
    const parts = input.isButton() ? input.customId.split(':') : [];
    if (command === 'report' || parts[2] === 'report') {
      const id = input.isChatInputCommand() ? input.options.getString('id', true) : parts[3]!;
      const report = await runs.readReview(member, channel, id);
      await input.editReply({content: 'Review report', components: [], allowedMentions: {parse: []},
        files: reportFiles(id,report)});
      return;
    }
    if (input.isChatInputCommand() && command === 'invite') {
      const [run, task, agent] = ['id', 'task', 'agent'].map((key) => input.options.getString(key, true));
      const invitation = await runs.invite(member, channel, run!, task!, agent!, input.id);
      await input.editReply({
        content: 'Invitation ' + invitation + ' is available in **Join run** for this task.',
        allowedMentions: { parse: [] }
      });
      return;
    }
    if (parts[2] === 'accept' || parts[2] === 'withdraw') {
      await runs.participation.manage(member, channel, parts[3]!, parts[2] === 'accept' ? 'accept' : 'revoke');
      await input.editReply({
        content:
          parts[2] === 'accept'
            ? 'Invitation accepted. Your enrolled worker can now list this task.'
            : 'Invitation withdrawn.',
        components: [],
        allowedMentions: { parse: [] }
      });
      return;
    }
    if (command === 'join' || parts[2] === 'join') {
      const run = input.isChatInputCommand() ? input.options.getString('id', true) : parts[3]!;
      const invites = await runs.participation.invitations(member, channel, run);
      const page = Math.max(0, Math.min(Math.floor((invites.length - 1) / 4), Number(parts[4]) || 0));
      const rows: ActionRowBuilder<ButtonBuilder>[] = [];
      const lines = ['**Join run**'];
      if (!invites.length) lines.push('You have no available invitations in this post.');
      else
        lines.push(
          'Accept to share the registered repository, task discussion and reviewed prerequisites with this enrollment. It can submit a patch for independent review.',
          'List accepted tasks on the host with `diswarm board run-work list ' + run + ' --credential-file PATH`.'
        );
      for (const i of invites.slice(page * 4, page * 4 + 4)) {
        lines.push(
          compact(escapeMarkdown(i.title), 75) +
            ' · ' +
            i.author +
            ' · launcher <@' +
            i.launcher +
            '>\nTask `' +
            i.task +
            '` · agent `' +
            i.agent +
            '` · ' +
            (i.accepted ? 'Accepted' : 'Awaiting owner')
        );
        const row = new ActionRowBuilder<ButtonBuilder>();
        if (!i.accepted && i.owner === member)
          row.addComponents(
            new ButtonBuilder()
              .setCustomId('dx:run:accept:' + i.id)
              .setLabel('Accept · ' + i.task.slice(0, 8))
              .setStyle(ButtonStyle.Primary)
          );
        row.addComponents(
          new ButtonBuilder()
            .setCustomId('dx:run:withdraw:' + i.id)
            .setLabel('Withdraw · ' + i.task.slice(0, 8))
            .setStyle(ButtonStyle.Secondary)
        );
        rows.push(row);
      }
      const navigation = new ActionRowBuilder<ButtonBuilder>();
      for (const [label, n] of [
        ['Previous', page - 1],
        ['Next', page + 1]
      ] as const) {
        if (n >= 0 && n * 4 < invites.length)
          navigation.addComponents(
            new ButtonBuilder()
              .setLabel(label)
              .setStyle(ButtonStyle.Secondary)
              .setCustomId('dx:run:join:' + run + ':' + n)
          );
      }
      if (navigation.components.length) rows.push(navigation);
      await input.editReply({ content: lines.join('\n'), components: rows, allowedMentions: { parse: [] } });
      return;
    }
    let id: string | undefined,
      page = 0,
      confirm = false;
    if (input.isChatInputCommand()) {
      const action = input.options.getSubcommand();
      const tasks = () =>
        (input.options.getString('tasks') ?? '')
          .trim()
          .split(/[\s,]+/)
          .filter(Boolean);
      if (['plan', 'start', 'review'].includes(action)) {
        const model = input.options.getString('model'),
          effort = input.options.getString('effort');
        if (effort && !model) throw new Error('Choose a model before selecting its reasoning effort.');
        id = await runs.start(member, input.id, channel, action === 'start' ? tasks() : [], {
          slots: input.options.getInteger('workers') ?? undefined,
          minutes: input.options.getInteger('minutes') ?? undefined,
          agent: action === 'start' ? (input.options.getString('agent') ?? undefined) : undefined,
          automatic: action === 'plan',
          publish: action === 'review' ? undefined : (input.options.getString('publish') ?? undefined),
          scenario: action === 'review' ? 'review' : 'pipeline',
          limits: runLimits(input.options.getInteger('budget-tokens'), input.options.getString('budget-usd')),
          workerModel: model ? { model, ...(effort ? { effort } : {}) } : undefined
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
      const [, , action, run, offset = '0'] = input.customId.split(':');
      if (!run || !/^\d{1,3}$/.test(offset) || !['view', 'ask', 'stop'].includes(action!))
        throw new Error('Open the run card again.');
      id = run;
      page = Number(offset);
      confirm = action === 'ask';
      if (action === 'stop') await runs.stop(member, channel, id);
    }
    const view = await runs.view(member, channel, id, page, sessionAccess);
    const button = (action: string, title: string, offset = view.page, style = ButtonStyle.Secondary) =>
      new ButtonBuilder().setLabel(title).setStyle(style).setCustomId(['dx', 'run', action, view.id, offset].join(':'));
    const buttons = new ActionRowBuilder<ButtonBuilder>();
    const lines = [
      '**' + view.scenario + ' run** · ' + view.status,
      compact(escapeMarkdown(view.objective), 360),
      escapeMarkdown(view.repository) +
        ' @ `' +
        view.revision.slice(0, 12) +
        '` · ' +
        view.slots +
        ' worker slot' +
        (view.slots === 1 ? '' : 's') +
        ' · <t:' +
        Math.floor(view.deadline / 1000) +
        ':R>'
    ];
    if (view.workerModel) lines.push('Requested model · '+escapeMarkdown(view.workerModel.model)+(view.workerModel.effort ? ' · '+escapeMarkdown(view.workerModel.effort) : ''));
    if (view.budget) {
      const b = view.budget;
      lines.push('Run budget · measurements from visible worker turns');
      if (b.limits.tokens !== null)
        lines.push(
          'Tokens · ' +
            (b.tokenWorkers ? b.tokens.toLocaleString('en-US') : 'unreported') +
            ' / ' +
            b.limits.tokens.toLocaleString('en-US') +
            ' · ' +
            b.tokenWorkers +
            '/' +
            b.workers +
            ' measured' +
            (b.tokens > b.limits.tokens ? ' · ' + (b.tokens - b.limits.tokens).toLocaleString('en-US') + ' over' : '')
        );
      if (b.limits.usdMicros !== null)
        lines.push(
          'USD · ' +
            (b.dollarWorkers ? usd(b.usdMicros) : 'unreported') +
            ' / ' +
            usd(b.limits.usdMicros) +
            ' · ' +
            b.dollarWorkers +
            '/' +
            b.workers +
            ' measured' +
            (b.estimated ? ' · includes estimated charges' : '') +
            (b.usdMicros > b.limits.usdMicros ? ' · ' + usd(b.usdMicros - b.limits.usdMicros) + ' over' : '')
        );
      if (b.workers) lines.push(b.settled + '/' + b.workers + ' final readings');
    } else {
      lines.push(
        'Session usage · ' +
          (view.measured
            ? view.tokens.toLocaleString('en-US') +
              ' tokens from ' +
              view.measured +
              '/' +
              view.workers +
              ' workers on visible tasks'
            : 'unreported') +
          ' · cost unreported'
      );
    }
    if (view.lastReport && !view.budget) {
      lines.push(
        view.firstReport === view.lastReport
          ? 'Last usage report <t:' + view.lastReport + ':R>'
          : 'Oldest usage report <t:' + view.firstReport + ':R> · latest <t:' + view.lastReport + ':R>'
      );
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
      if (view.page) buttons.addComponents(button('view', 'Previous', view.page - 1));
      if (view.more) buttons.addComponents(button('view', 'Next', view.page + 1));
      buttons.addComponents(button('view', 'Refresh'));
      if (view.scenario === 'Pipeline' && !view.budget && !view.workerModel) buttons.addComponents(button('join', 'Join run'));
      if (view.scenario === 'Review' && view.status === 'Completed') buttons.addComponents(button('report', 'Read report'));
      if (view.canStop) buttons.addComponents(button('ask', 'Stop run', view.page, ButtonStyle.Danger));
    }
    const components: (ActionRowBuilder<ButtonBuilder> | ActionRowBuilder<StringSelectMenuBuilder>)[] = [buttons];
    const selectable = view.tasks.filter((t) => !['completed', 'failed', 'canceled'].includes(t.state));
    if (view.canStop && !confirm && selectable.length) {
      const menu = new StringSelectMenuBuilder()
        .setCustomId('dx:run:guide:' + view.id)
        .setPlaceholder('Add guidance to a task')
        .addOptions(
          selectable.map((t) => ({
            label: compact(t.title || 'Task', 90),
            description: 'Task ' + t.task,
            value: String(t.position)
          }))
        );
      components.push(new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu));
    }
    const steerable = view.tasks.flatMap((task) =>
      task.sessions
        .filter((s) => s.steer)
        .map((s) => ({
          label: compact(s.role + ' · ' + (task.title || task.task), 95),
          description: 'Send to this active turn · ' + task.task,
          value: s.steer!
        }))
    );
    if (view.canStop && !confirm && steerable.length) {
      const menu = new StringSelectMenuBuilder()
        .setCustomId('dx:run:steer:' + view.id)
        .setPlaceholder('Steer an active turn')
        .addOptions(steerable);
      components.push(new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu));
    }
    await input.editReply({ content: lines.join('\n'), components, allowedMentions: { parse: [] } });
  } catch (error) {
    const content = (error as Error).message;
    if (input.deferred || input.replied)
      await input.editReply({ content, components: [], allowedMentions: { parse: [] } });
    else await input.reply({ ...hidden, content });
  }
}
