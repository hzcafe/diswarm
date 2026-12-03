import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
  SlashCommandSubcommandGroupBuilder,
  escapeMarkdown,
  type ButtonInteraction,
  type ChatInputCommandInteraction
} from 'discord.js';
import { factoryViews, type FactoryView } from './factory-overview.js';
import type { Factory, FactoryChange } from './factory.js';

export function factoryCommands() {
  const group = new SlashCommandSubcommandGroupBuilder()
    .setName('factory')
    .setDescription('Manage GitHub work in this adopted post');
  for (const name of ['onboard', 'revoke'])
    group.addSubcommand((c) =>
      c
        .setName(name)
        .setDescription(
          name === 'onboard'
            ? 'Propose importing new GitHub work into this post'
            : 'Propose withdrawing a repository mapping'
        )
        .addStringOption((o) =>
          o.setName('repository').setDescription('GitHub owner/name or repository URL').setRequired(true)
        )
    );
  group.addSubcommand((c) =>
    c
      .setName('overview')
      .setDescription('Browse recent GitHub work across the Factory posts you can read')
      .addStringOption((o) =>
        o
          .setName('view')
          .setDescription('Work to display')
          .addChoices(...factoryViews.map((value) => ({ name: value, value })))
      )
      .addIntegerOption((o) => o.setName('page').setDescription('Results page').setMinValue(1).setMaxValue(100000))
  );
  return group
    .addSubcommand((c) =>
      c
        .setName('status')
        .setDescription('See mappings, requests and recent activity in this post')
        .addIntegerOption((o) =>
          o.setName('page').setDescription('Results page').setMinValue(1).setMaxValue(100000)
        )
    )
    .addSubcommand((c) =>
      c
        .setName('review')
        .setDescription('Inspect a mapping proposal and review its scope')
        .addStringOption((o) =>
          o.setName('id').setDescription('Proposal ID shown in Factory status').setRequired(true)
        )
    )
    .addSubcommand((c) =>
      c
        .setName('item')
        .setDescription('See a GitHub issue or pull request and its recent activity')
        .addStringOption((o) => o.setName('repository').setDescription('GitHub owner/name').setRequired(true))
        .addIntegerOption((o) =>
          o.setName('number').setDescription('Issue or pull request number').setRequired(true).setMinValue(1)
        )
        .addIntegerOption((o) =>
          o.setName('page').setDescription('Activity page').setMinValue(1).setMaxValue(100000)
        )
    );
}

const button = (label: string, action: string, id: string, style = ButtonStyle.Secondary) =>
  new ButtonBuilder().setLabel(label).setCustomId(['dx', 'factory', action, id].join(':')).setStyle(style);
function preview(s: FactoryChange, operator: boolean) {
  const action = s.action === 'onboard' ? 'Import new GitHub work' : 'Withdraw mapping';
  const text = [
    '**' + action + '** · ' + (s.decision ?? 'Awaiting review'),
    '`' + s.repository + '` · repository ' + s.repo + ' · installation ' + s.installation,
    'Destination <#' + s.channel + '> · requested by <@' + s.actor + '>',
    s.action === 'onboard'
      ? 'Readers of this post can inspect titles, state and activity for new issues and same-repository pull requests starting the first full second after approval. This mapping grants inbound access only.'
      : 'Approval stops imports and closes access to this mapping’s records in Discord.',
    'Proposal `' + s.id + '`' + (s.reviewer ? ' · reviewed by <@' + s.reviewer + '>' : '')
  ];
  const components = [];
  if (!s.decision && operator)
    components.push(
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        button(
          'Approve ' + (s.action === 'onboard' ? 'mapping' : 'withdrawal'),
          'accept',
          s.id,
          ButtonStyle.Primary
        ),
        button('Decline', 'decline', s.id)
      )
    );
  return { content: text.join('\n'), components };
}

export async function interactFactory(
  input: ButtonInteraction | ChatInputCommandInteraction,
  factory: Factory | undefined,
  forum?: string
) {
  if (input.isButton()) await input.deferUpdate();
  else await input.deferReply({ flags: MessageFlags.Ephemeral });
  const reply = (content: string, components: ActionRowBuilder<ButtonBuilder>[] = []) =>
    input.editReply({
      content:
        factory && !factory.receiverOnline
          ? 'GitHub webhook listener offline · retrying on the host.\n' + content
          : content,
      components,
      allowedMentions: { parse: [] }
    });
  const channel = input.channelId,
    member = input.user.id;
  const overview = input.isChatInputCommand()
    ? input.options.getSubcommand() === 'overview'
    : input.customId.startsWith('dx:factory:overview:');
  const inPost = input.channel?.isThread() && input.channel.parentId === forum;
  if (!factory || !forum || !channel || (!inPost && !(overview && channel === forum))) {
    await reply('Open an adopted post in the configured Factory forum.');
    return;
  }
  try {
    if (overview) {
      const parts = input.isButton() ? input.customId.split(':') : [];
      const view = (
        input.isChatInputCommand() ? (input.options.getString('view') ?? 'recent') : parts[3]
      ) as FactoryView;
      const page = input.isChatInputCommand() ? (input.options.getInteger('page') ?? 1) : Number(parts[4]);
      const { counts, rows, more } = await factory.overview(member, channel, view, page);
      const count = (n: number, one: string, many: string) => n + ' ' + (n === 1 ? one : many);
      const text = [
        '**Factory** · ' +
          count(counts.repositories, 'repository', 'repositories') +
          ' · ' +
          count(counts.openPulls, 'open PR', 'open PRs'),
        'Last 7 days · ' +
          count(counts.events, 'delivery', 'deliveries') +
          ' · ' +
          count(counts.subjects, 'active item', 'active items'),
        '',
        { repositories: 'Repositories', recent: 'Recent work', 'open-pulls': 'Open pull requests' }[view] +
          ' · page ' +
          page,
        ...rows.map(
          (r) =>
            '`' +
            r.repository +
            (r.number ? '#' + r.number : '') +
            '` · <#' +
            r.channel +
            '>' +
            (r.title ? '\n' + escapeMarkdown(r.title.slice(0, 70)) + ' · ' + r.state : '')
        )
      ];
      if (!rows.length) text.push('No matching work on this page.');
      const buttons = factoryViews
        .filter((v) => v !== view)
        .map((v) =>
          button(
            { repositories: 'Repositories', recent: 'Recent work', 'open-pulls': 'Open PRs' }[v],
            'overview',
            v + ':1'
          )
        );
      if (page > 1) buttons.push(button('Previous', 'overview', view + ':' + (page - 1)));
      if (more) buttons.push(button('Next', 'overview', view + ':' + (page + 1)));
      await reply(text.join('\n'), [new ActionRowBuilder<ButtonBuilder>().addComponents(...buttons)]);
      return;
    }
    if (input.isChatInputCommand()) {
      const action = input.options.getSubcommand();
      const page = input.options.getInteger('page') ?? 1;
      if (action === 'status') {
        const { records, more } = await factory.view(member, channel, page);
        const lines = records.map(({ row, active, week, recent }) => {
          if (!row.decision)
            return '`' + row.repository + '` · ' + row.action + ' requested\nProposal `' + row.id + '`';
          const state = row.action === 'revoke' ? 'withdrawn' : active ? 'active' : 'inactive';
          return (
            '`' +
            row.repository +
            '` · ' +
            state +
            (active
              ? '\n' +
                week.events +
                (week.events === 1 ? ' event on ' : ' events on ') +
                week.subjects +
                (week.subjects === 1 ? ' item received in 7 days' : ' items received in 7 days') +
                (recent.length ? ' · ' + recent.map((n) => '#' + n).join(', ') : '')
              : '')
          );
        });
        const buttons = records
          .filter((r) => !r.row.decision)
          .map(({ row }) => button('Review ' + row.repository.slice(0, 69), 'show', row.id));
        await reply(
          [
            '**Factory** · page ' + page,
            ...(lines.length ? lines : ['No mappings or pending requests on this page.']),
            ...(more ? ['More mappings on page ' + (page + 1) + '.'] : [])
          ].join('\n\n'),
          buttons.length ? [new ActionRowBuilder<ButtonBuilder>().addComponents(...buttons)] : []
        );
        return;
      }
      if (action === 'item') {
        const { item, actions, repository, more } = await factory.item(
          member,
          channel,
          input.options.getString('repository', true),
          input.options.getInteger('number', true),
          page
        );
        const link =
          'https://github.com/' +
          repository +
          '/' +
          (item.kind === 'pull' ? 'pull' : 'issues') +
          '/' +
          item.number;
        const lines = [
          '**' + escapeMarkdown(item.title.slice(0, 220)) + '**',
          '[' +
            repository +
            '#' +
            item.number +
            '](<' +
            link +
            '>) · ' +
            item.state +
            ' · author ' +
            escapeMarkdown(item.author),
          ...(item.head ? ['Head `' + item.head + '`'] : []),
          ...actions.map(
            (a) =>
              a.action +
              (a.head ? ' · `' + a.head.slice(0, 12) + '`' : '') +
              ' · GitHub user ' +
              a.sender +
              ' · <t:' +
              Math.floor(a.sourceTime / 1000) +
              ':f>'
          ),
          ...(more ? ['More activity on page ' + (page + 1) + '.'] : [])
        ];
        await reply(lines.join('\n'));
        return;
      }
      let s: FactoryChange;
      if (action === 'review') s = await factory.proposal(member, channel, input.options.getString('id', true));
      else if (action === 'onboard' || action === 'revoke')
        s = await factory.propose(member, channel, input.id, input.options.getString('repository', true), action);
      else throw Error('Unknown Factory action.');
      const p = preview(s, factory.isOperator(member));
      await reply(p.content, p.components);
      return;
    }
    const [, , action, id] = input.customId.split(':');
    if (!id || !['show', 'accept', 'decline'].includes(action ?? '')) throw Error('Unknown Factory control.');
    const s =
      action === 'show'
        ? await factory.proposal(member, channel, id)
        : await factory.review(member, channel, id, action === 'accept');
    const p = preview(s, factory.isOperator(member));
    await reply(p.content, p.components);
  } catch (error) {
    await reply(error instanceof Error ? error.message : 'Factory request failed.');
  }
}
