import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags, ModalBuilder, TextInputBuilder, TextInputStyle, type ModalSubmitInteraction,
  SlashCommandSubcommandGroupBuilder,
  escapeMarkdown,
  type ButtonInteraction,
  type ChatInputCommandInteraction
} from 'discord.js';
import { workflowSelection, type CIRetry } from './pr-ci-retries.js';
import { failedWorkflow } from './github-workflow-retry.js';
import { factoryViews, type FactoryView } from './factory-overview.js';
import type { Factory, FactoryChange } from './factory.js';
import type { FactoryReply } from './factory-replies.js';
import type { Swarm } from './swarm.js';

export function factoryCommands() {
  const group = new SlashCommandSubcommandGroupBuilder()
    .setName('factory')
    .setDescription('Manage this post’s GitHub work');
  group.addSubcommand(c => c.setName('triage').setDescription('Preview read-only issue triage'));
  group.addSubcommand(c => c.setName('pull-request').setDescription('Preview a draft PR for the reviewed patch'));
  group.addSubcommand(c => c.setName('follow-pr').setDescription('Manage check-ins on this task’s PR')
    .addIntegerOption(o=>o.setName('number').setDescription('Published PR number').setMinValue(1).setRequired(true)));
  group.addSubcommand(c => c.setName('retry-ci').setDescription('Inspect or retry a flaky Actions run')
    .addIntegerOption(o=>o.setName('number').setDescription('Published PR number').setMinValue(1).setRequired(true))
    .addIntegerOption(o=>o.setName('run').setDescription('Actions run ID').setMinValue(1).setRequired(true))
    .addStringOption(o=>o.setName('reason').setDescription('Reason for retry (omit to view receipt)').setMaxLength(300)));
  group.addSubcommand(c => c.setName('revise-pr').setDescription('Address PR feedback with paired workers')
    .addIntegerOption(o=>o.setName('number').setDescription('Published PR number').setMinValue(1).setRequired(true))
    .addStringOption(o=>o.setName('scope').setDescription('Fix needed at the PR head').setMaxLength(500).setRequired(true))
    .addStringOption(o=>o.setName('check').setDescription('Regression command for both workers').setMaxLength(240).setRequired(true)));
  group.addSubcommand(c => c.setName('resume-review').setDescription('Resume an unblocked issue review'));
  group.addSubcommand(c => c.setName('implement').setDescription('Review a triaged issue’s scope and test')
    .addStringOption(o => o.setName('scope').setDescription('Agreed change').setMaxLength(500).setRequired(true))
    .addStringOption(o => o.setName('check').setDescription('Local test command').setMaxLength(240).setRequired(true)));
  for (const name of ['reply-access','reply']) group.addSubcommand((c) => {
    c.setName(name).setDescription(name === 'reply' ? 'Preview a reply to GitHub' : 'Review a member’s GitHub reply access')
      .addStringOption(o=>o.setName('repository').setDescription('GitHub owner/name').setRequired(true))
      .addIntegerOption(o=>o.setName('number').setDescription('Issue or PR number').setMinValue(1).setRequired(true));
    if (name === 'reply-access') return c.addUserOption(o=>o.setName('author').setDescription('Member allowed to reply').setRequired(true))
      .addStringOption(o=>o.setName('access').setDescription('Change to review').setRequired(true)
        .addChoices({name:'Allow replies',value:'allow'},{name:'Withdraw permission',value:'withdraw'}));
    return c.addStringOption(o=>o.setName('text').setDescription('Reply text').setMaxLength(1200).setRequired(true))
      .addIntegerOption(o=>o.setName('inline').setDescription('Inline review comment ID').setMinValue(1));
  });
  group.addSubcommand(c=>c.setName('receipt').setDescription('Check GitHub reply delivery')
    .addStringOption(o=>o.setName('id').setDescription('Preview’s reply ID').setRequired(true)));
  group.addSubcommand(c=>c.setName('deployment-access').setDescription('Review deployment access')
    .addStringOption(o=>o.setName('repository').setDescription('GitHub owner/name').setRequired(true))
    .addStringOption(o=>o.setName('access').setDescription('Change to preview').setRequired(true)
      .addChoices({name:'Include deployment events',value:'enable'},{name:'Withdraw deployment access',value:'withdraw'})));
  for (const name of ['onboard', 'revoke'])
    group.addSubcommand((c) => {
      c.setName(name)
        .setDescription(
          name === 'onboard'
            ? 'Propose importing new GitHub work into this post'
            : 'Propose withdrawing a repository mapping'
        )
        .addStringOption((o) =>
          o.setName('repository').setDescription('GitHub owner/name or URL').setRequired(true)
        );
      if (name === 'onboard')
        c.addStringOption((o) =>
          o
            .setName('destination')
            .setDescription('Import destination')
            .addChoices(
              { name: 'Private detail in this post', value: 'setup' },
              { name: 'One forum post per issue or PR', value: 'posts' },
              { name: 'One post per item, with worker triage for issues', value: 'triage' }
            )
        );
      return c;
    });
  group.addSubcommand((c) =>
    c
      .setName('overview')
      .setDescription('Browse recent GitHub activity')
      .addStringOption((o) =>
        o
          .setName('view')
          .setDescription('Work to display')
          .addChoices(...factoryViews.map((value) => ({ name: value, value })))
      )
      .addIntegerOption((o) =>
        o.setName('page').setDescription('Results page').setMinValue(1).setMaxValue(100000)
      )
  );
  return group
    .addSubcommand((c) =>
      c
        .setName('status')
        .setDescription('View this post’s mappings and activity')
        .addIntegerOption((o) =>
          o.setName('page').setDescription('Results page').setMinValue(1).setMaxValue(100000)
        )
    )
    .addSubcommand((c) =>
      c
        .setName('review')
        .setDescription('Review a proposed mapping')
        .addStringOption((o) =>
          o.setName('id').setDescription('ID from Factory status').setRequired(true)
        )
    )
    .addSubcommand((c) =>
      c
        .setName('item')
        .setDescription('Inspect an issue or PR')
        .addStringOption((o) => o.setName('repository').setDescription('GitHub owner/name').setRequired(true))
        .addIntegerOption((o) =>
          o.setName('number').setDescription('Issue or PR number').setRequired(true).setMinValue(1)
        )
        .addStringOption((o) =>
          o
            .setName('view')
            .setDescription('Detail to display')
            .addChoices(
              { name: 'Activity', value: 'activity' },
              { name: 'CI for current head', value: 'ci' },
              { name: 'PR reviews and comments', value: 'feedback' },
              { name: 'PR deployments', value: 'deployments' }
            )
        )
        .addIntegerOption((o) =>
          o.setName('page').setDescription('Activity page').setMinValue(1).setMaxValue(100000)
        )
    );
}

const button = (label: string, action: string, id: string, style = ButtonStyle.Secondary) =>
  new ButtonBuilder().setLabel(label).setCustomId(['dx', 'factory', action, id].join(':')).setStyle(style);
function replyCard(r:FactoryReply) {
  const page='https://github.com/'+r.repository+'/'+(r.kind==='issue'?'issues':'pull')+'/'+r.number;
  const destination=r.parent ? 'Inline review #'+r.parent : (r.kind==='issue'?'Issue':'PR')+' timeline';
  const status=r.delivered?'Delivered':r.declined?'Declined by GitHub':r.attempted?'Awaiting GitHub confirmation':
    r.retryAt>Date.now()?'Rate limited':'Ready to send';
  const text=['**GitHub reply** · '+status,
    '['+r.repository+'#'+r.number+' · '+destination+'](<'+page+(r.parent?'#discussion_r'+r.parent:'')+'>)',
    r.body,'— Discord member '+r.author,
    'GitHub bot '+r.bot+' · Reply ID `'+r.id+'`'];
  if(r.remote && r.delivered) text.push('[Open delivered reply](<'+page+(r.parent?'#discussion_r':'#issuecomment-')+r.remote+'>)');
  return {content:text.join('\n\n'),components:r.delivered || r.declined ? [] :
    [new ActionRowBuilder<ButtonBuilder>().addComponents(r.attempted
      ? button('Check delivery','checkreply',r.id) : button('Send to GitHub','sendreply',r.id,ButtonStyle.Primary))]};
}
function preview(s: FactoryChange, operator: boolean) {
  const action = s.action === 'onboard' ? 'Import new GitHub work' : 'Withdraw mapping';
  const text = [
    '**' + action + '** · ' + (s.decision ?? 'Awaiting review'),
    '`' + s.repository + '` · repository ' + s.repo + ' · installation ' + s.installation,
    'Destination <#' + s.channel + '> · requested by <@' + s.actor + '>',
    s.action === 'onboard'
      ? 'Readers of this post can inspect titles and activity for new issues and same-repository pull requests starting the first full second after approval. Subscribed PR events include CI results, attributed reviews and comment excerpts. This mapping grants inbound access only.'
      : 'Approval stops imports and closes access to this mapping’s records in Discord.',
    ...(s.itemPosts
      ? [
          'Create one task post per external issue or PR in <#' +
            s.forum +
            '>. Everyone who can read the forum can see the repository name, item title and GitHub link. The reviewing operator owns the task. Withdrawing stops new posts. Existing posts remain visible.'
        ]
      : []),
    ...(s.triageScope ? ['Store signed issue descriptions. Launchers in the issue post can send the description to a read-only worker at commit `' +
      JSON.parse(s.triageScope).revision + '`. Its linked session and the shared task can expose issue and source details to their readers.'] : []),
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

function issueWorkPreview({ draft, issue }: Awaited<ReturnType<Factory['proposeIssueWork']>>) {
  return { content: [
    '**Implement ' + issue.repository + '#' + issue.ref.number + '** · ' + draft.kind,
    escapeMarkdown(draft.scope), 'Run `' + draft.command + '` at base `' + issue.revision + '`.',
    'Two workers receive the issue and agreed scope in separate writable checkouts. The candidate patch, check results and review go to <#' +
      draft.channel + '>. Everyone who can read this post can download the code change.'
  ].join('\n'), components: [new ActionRowBuilder<ButtonBuilder>().addComponents(button('Start implementation and review', 'issuework', draft.id, ButtonStyle.Primary))] };
}
function issueTriagePreview(issue: Awaited<ReturnType<Factory['prepareTriage']>>, channel: string) {
  return { content: '**Triage ' + issue.repository + '#' + issue.ref.number + '** · ' + escapeMarkdown(issue.title.slice(0, 180)) +
    '\nSend the signed issue description to a read-only worker at `' + issue.revision + '`. ' +
    'The linked session can show the description. The answer and source citations go to <#' + channel + '>.',
    components: [new ActionRowBuilder<ButtonBuilder>().addComponents(button('Start triage', 'triage', issue.token, ButtonStyle.Primary))] };
}

function issuePullPreview(p: Awaited<ReturnType<Factory['reviewedIssue']>>, queue: Swarm['issuePulls']) {
  const saved = queue?.status(p.review.task, p.scopeKey);
  if (saved?.state === 'sent')
    return { content: 'Reviewed pull request for ' + p.repository + '#' + p.issue.number + ' · ' + saved.detail, components: [] };
  if (saved?.state === 'pending')
    return { content: 'Draft PR publication for ' + p.repository + '#' + p.issue.number +
      ' is pending. Diswarm will check the approved request again.', components: [] };
  return {
    content: '**Draft pull request for ' + p.repository + '#' + p.issue.number + '**\n' +
      'Publish the reviewed patch to `' + p.repository + '` against `' + p.base + '` at `' + p.review.candidate.revision +
      '`. People with repository access can see the change, scope, regression command and independent reviewer’s summary.\n' +
      escapeMarkdown(p.issue.scope) + '\nCheck `' + p.issue.command + '` · patch `' + p.review.candidate.hash + '`.',
    components: [new ActionRowBuilder<ButtonBuilder>().addComponents(button('Confirm draft PR', 'issuepull', p.token, ButtonStyle.Primary))]
  };
}

export async function interactIssueControl(input: ButtonInteraction | ModalSubmitInteraction, factory: Factory | undefined,
  forum: string | undefined, swarm?: Pick<Swarm, 'resumeIssueReview' | 'issuePulls'>) {
  const [, , , id, epoch, action] = input.customId.split(':');
  const member = input.user.id, channel = input.channelId;
  if (!factory || !channel || !input.channel?.isThread() || input.channel.parentId !== forum ||
      !factory.currentIssueControl(channel, id ?? '', Number(epoch), action ?? '')) {
    await input.reply({ content: 'This issue control is out of date. Open the current task card.', flags: MessageFlags.Ephemeral });
    return;
  }
  if (input.isButton() && action === 'implement' && factory.isOperator(member)) {
    const scope = new TextInputBuilder().setCustomId('scope').setLabel('Agreed change').setStyle(TextInputStyle.Paragraph)
      .setRequired(true).setMaxLength(500);
    const command = new TextInputBuilder().setCustomId('check').setLabel('Local regression command').setStyle(TextInputStyle.Short)
      .setRequired(true).setMaxLength(240).setPlaceholder('bun test tests/totals.test.ts');
    await input.showModal(new ModalBuilder().setTitle('Implement with independent review').setCustomId(input.customId)
      .addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(scope), new ActionRowBuilder<TextInputBuilder>().addComponents(command)));
    return;
  }
  await input.deferReply({ flags: MessageFlags.Ephemeral });
  try {
    const response = action === 'pull' && input.isButton() ? issuePullPreview(await factory.reviewedIssue(member, channel), swarm?.issuePulls)
      : action === 'triage' && input.isButton() ? issueTriagePreview(await factory.prepareTriage(member, channel), channel)
      : action === 'resume-review' && input.isButton() && swarm ? { content: 'Accepted review of candidate `' + await swarm.resumeIssueReview(member, input.id, channel) + '`.' }
      : action === 'implement' && input.isModalSubmit() ? issueWorkPreview(await factory.proposeIssueWork(member, channel, input.id,
          input.fields.getTextInputValue('scope'), input.fields.getTextInputValue('check')))
      : { content: 'A Board operator and configured swarm launcher must approve this work.' };
    await input.editReply({ ...response, allowedMentions: { parse: [] } });
  } catch (error) {
    await input.editReply({ content: error instanceof Error ? error.message : 'The issue action is unavailable.', allowedMentions: { parse: [] } });
  }
}

function retryCard(r: CIRetry) {
  const url = 'https://github.com/' + r.repository + '/actions/runs/' + r.runId;
  const lines = [
    '**Workflow retry · ' + r.state + '**',
    escapeMarkdown(r.path) + ' · [Actions run ' + r.runId + '](<' + url + '>)',
    'PR #' + r.number + ' · commit `' + r.head.slice(0, 12) + '`',
    'Reason · ' + escapeMarkdown(r.reason)
  ];
  const controls: ButtonBuilder[] = [];
  if (r.state === 'draft') {
    lines.push('Retry failed jobs and their dependent jobs once if the first attempt fails or times out. GitHub uses the original trigger actor’s workflow permissions. The reason and outcome will appear in <#' + r.channel + '>.');
    controls.push(button('Allow one retry', 'retryci', r.id, ButtonStyle.Primary));
  }
  if (r.state === 'armed') controls.push(button('Withdraw retry', 'withdrawci', r.id));
  if (r.detail) lines.push(escapeMarkdown(r.detail).slice(0, 350));
  return {content: lines.join('\n'), components: controls.length ? [new ActionRowBuilder<ButtonBuilder>().addComponents(controls)] : []};
}

export async function interactWorkflowRetry(input: ButtonInteraction | ChatInputCommandInteraction | ModalSubmitInteraction,
  factory: Factory | undefined, forum: string | undefined, follows?: Swarm['followups']) {
  const member = input.user.id, channel = input.channelId;
  if (!forum || !channel || !follows || !factory?.isOperator(member) || !input.channel?.isThread() || input.channel.parentId !== forum) {
    await input.reply({content:'Workflow retries are unavailable in this post.',flags:MessageFlags.Ephemeral});
    return;
  }
  if (input.isButton() && input.customId.startsWith('dx:factory:cireason:')) {
    const reason = new TextInputBuilder().setCustomId('reason').setLabel('Why is this failure flaky or unrelated?')
      .setStyle(TextInputStyle.Paragraph).setMaxLength(300).setRequired(true);
    await input.showModal(new ModalBuilder().setCustomId(input.customId).setTitle('Review a workflow retry')
      .addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(reason)));
    return;
  }
  if (input.isButton()) await input.deferUpdate();
  else await input.deferReply({flags:MessageFlags.Ephemeral});
  const retries = follows.retries;
  try {
    let r: CIRetry;
    if (input.isChatInputCommand()) {
      const number = input.options.getInteger('number', true), run = input.options.getInteger('run', true);
      const reason = input.options.getString('reason');
      r = reason ? await retries.propose(member,channel,number,run,reason,input.id) : await retries.receipt(member,channel,number,run);
    } else if (input.isModalSubmit()) {
      const [, , , number, run, selection] = input.customId.split(':');
      if (!selection) throw Error('Open CI for the current head.');
      r = await retries.propose(member,channel,Number(number),Number(run),input.fields.getTextInputValue('reason'),input.id,selection);
    } else {
      const [, , action, id] = input.customId.split(':');
      r = await retries.decide(member,channel,id!,action==='withdrawci'?'withdraw':'confirm');
    }
    await input.editReply({...retryCard(r),allowedMentions:{parse:[]}});
  } catch (error) {
    await input.editReply({content:error instanceof Error ? error.message : 'Workflow retry unavailable.',components:[],allowedMentions:{parse:[]}});
  }
}

export async function interactFactory(
  input: ButtonInteraction | ChatInputCommandInteraction,
  factory: Factory | undefined,
  forum?: string,
  swarm?: Pick<Swarm, 'launch' | 'resumeIssueReview' | 'issuePulls' | 'followups' | 'revisions'>
) {
  if (input.isButton() && !input.customId.startsWith('dx:factory:subject:')) await input.deferUpdate();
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
    const cmd=input.isChatInputCommand()?input.options.getSubcommand():undefined;
    if (cmd==='revise-pr' || (input.isButton() && (input.customId.startsWith('dx:factory:revision:') || input.customId.startsWith('dx:factory:stoprevision:')))) {
      if (!swarm?.revisions) throw Error('The revision supervisor is unavailable.');
      const r=input.isChatInputCommand()
        ? await swarm.revisions.propose(member,channel,input.options.getInteger('number',true),input.options.getString('scope',true),input.options.getString('check',true))
        : (input as ButtonInteraction).customId.startsWith('dx:factory:stoprevision:')
          ? await swarm.revisions.stop(member,channel,(input as ButtonInteraction).customId.split(':')[3]!)
          : await swarm.revisions.confirm(member,channel,(input as ButtonInteraction).customId.split(':')[3]!);
      const text=['**PR revision · #'+r.number+'** · '+r.state,
        (r.fingerprint?'Work on the observed feedback':'Wait for the first failing check or request for changes')+' at commit `'+r.head+'`. An implementer and an independent reviewer will receive current GitHub review excerpts, the scope and the test below. Their linked sessions can show those excerpts. This forum can see their task and patch. An accepted patch updates this same GitHub PR and posts a review receipt for repository readers.',
        escapeMarkdown(r.change), 'Test · `'+r.command+'`',
        ...(r.post?['Work post <#'+r.post+'>']:[]),...(r.detail?[escapeMarkdown(r.detail).slice(0,350)]:[])];
      await reply(text.join('\n'),r.state==='draft'?[new ActionRowBuilder<ButtonBuilder>().addComponents(button(r.fingerprint?'Start paired revision':'Arm paired revision','revision',r.id,ButtonStyle.Primary))]:[]);
      return;
    }
    if (cmd === 'follow-pr' || (input.isButton() && input.customId.startsWith('dx:factory:prfollow:'))) {
      if (!swarm?.followups) throw Error('The PR check-in supervisor is unavailable.');
      const [, , , action, n, token] = input.isButton() ? input.customId.split(':') : [];
      const number = input.isChatInputCommand() ? input.options.getInteger('number', true) : Number(n);
      if (!Number.isSafeInteger(number) || number < 1) throw Error('Invalid pull request number.');
      const panel = token && action ? await swarm.followups.act(member,channel,number,action,token) :
        await swarm.followups.panel(member,channel,number);
      const title = '**PR check-ins · ' + panel.source.target.repository + '#' + number + '** · ' + panel.state;
      const lines = [title, 'Read GitHub reviews, comments and CI. Share status, check names and links with everyone in <#' + channel +
        '>. Check-ins run for up to eight days and stop at merge or closure.'];
      if (panel.last) lines.push('Last observed head `'+panel.last.head+'` · '+panel.last.state+'.');
      if (panel.state === 'watching' && panel.last && (panel.last.failed.length || panel.last.changes.length))
        lines.push('Use `/diswarm factory revise-pr` to have an implementer and independent reviewer address this feedback.');
      if (panel.state === 'watching' && panel.last?.failed.length)
        lines.push('For a known flaky or unrelated Actions failure, use `/diswarm factory retry-ci` with the workflow run ID.');
      if (panel.due > 0 && panel.state === 'watching') lines.push('Next check <t:'+Math.floor(panel.due/1000)+':R>.');
      if (panel.detail) lines.push(escapeMarkdown(panel.detail).slice(0,350));
      const controls = panel.state === 'watching' ? [['Check now','check'],['Stop check-ins','stop']] :
        panel.state === 'merged' ? [] : [[panel.state === 'closed' ? 'Follow if reopened' : 'Start check-ins','start']];
      const buttons=controls.map(([label,act]) => button(label!,'prfollow',[act,number,panel.token].join(':')));
      const revision=await swarm.revisions?.latest(member,channel,number);
      if(revision) {
        lines.push('Paired revision · '+revision.state+(revision.post?' · <#'+revision.post+'>':'')+
          (revision.detail?' · '+escapeMarkdown(revision.detail).slice(0,200):''));
        if(['waiting','preparing','posting','launching','running','publishing'].includes(revision.state))
          buttons.push(button('Stop revision','stoprevision',revision.id));
      }
      await reply(lines.join('\n'), buttons.length ? [new ActionRowBuilder<ButtonBuilder>().addComponents(buttons)] : []);
      return;
    }
    if (cmd === 'pull-request') {
      const preview = issuePullPreview(await factory.reviewedIssue(member, channel), swarm?.issuePulls);
      await reply(preview.content, preview.components);
      return;
    }
    if (input.isButton() && input.customId.startsWith('dx:factory:issuepull:')) {
      if (!swarm?.issuePulls) throw Error('The publication supervisor is unavailable.');
      await reply(await swarm.issuePulls.approve(member, channel, input.customId.split(':')[3]!));
      return;
    }
    if (cmd === 'resume-review') {
      if (!swarm) throw Error('The swarm supervisor is unavailable.');
      const hash = await swarm.resumeIssueReview(member, input.id, channel);
      await reply('Accepted independent review of the original candidate `' + hash + '`.');
      return;
    }
    if (cmd === 'implement' && input.isChatInputCommand()) {
      const preview = issueWorkPreview(await factory.proposeIssueWork(member, channel, input.id,
        input.options.getString('scope', true), input.options.getString('check', true)));
      await reply(preview.content, preview.components);
      return;
    }
    if (input.isButton() && input.customId.startsWith('dx:factory:issuework:')) {
      const { draft, ref } = await factory.confirmIssueWork(member, channel, input.customId.split(':')[3]!);
      if (!swarm) throw Error('The swarm supervisor is unavailable.');
      await swarm.launch(member, 'factory-implement-' + draft.id, channel, draft.task, draft.epoch, draft.version,
        'issue-work', undefined, undefined, ref);
      await reply('Accepted implementation and independent review for this issue.');
      return;
    }
    if (cmd === 'triage' || (input.isButton() && input.customId.startsWith('dx:factory:triage:'))) {
      const issue = await factory.prepareTriage(member, channel);
      if (input.isButton()) {
        if (issue.token !== input.customId.split(':')[3]) throw Error('The issue, worker settings or task changed. Preview triage again.');
        if (!swarm) throw Error('The swarm supervisor is unavailable.');
        await swarm.launch(member, input.id, channel, issue.task, issue.epoch, issue.version,
          'triage', undefined, undefined, issue.ref);
        await reply('Started read-only triage for ' + issue.repository + '#' + issue.ref.number + '.');
      } else {
        const preview = issueTriagePreview(issue, channel);
        await reply(preview.content, preview.components);
      }
      return;
    }
    const [,,act,rid]=input.isButton()?input.customId.split(':'):[];
    if((cmd==='deployment-access' && input.isChatInputCommand()) || (act==='deploypolicy' && rid)) {
      const {change,repository}=await factory.deploymentPolicy(member,channel,input.isChatInputCommand()
        ? {repository:input.options.getString('repository',true),enabled:input.options.getString('access',true)==='enable',request:input.id}
        : {id:rid!});
      await reply(['**GitHub deployments** · '+(change.revision===null?'Awaiting confirmation':'Confirmed'),
        '`'+repository+'` · mapping in <#'+channel+'>',
        change.enabled?'Import new deployment events. Readers of a linked PR can see its environment, environment link, state, commit and reporting GitHub identity in its private details.':
          'Stop imports and close access to deployment records from this approval.'].join('\n'),
        change.revision===null?[new ActionRowBuilder<ButtonBuilder>().addComponents(button('Confirm '+(change.enabled?'imports':'withdrawal'),'deploypolicy',change.id,ButtonStyle.Primary))]:[]);
      return;
    }
    if ((cmd==='reply-access' && input.isChatInputCommand()) || (act==='grantreply' && rid)) {
      const grant=input.isChatInputCommand()
        ? await factory.replies.propose(member,channel,input.options.getString('repository',true),input.options.getInteger('number',true),
          input.options.getUser('author',true).id,input.options.getString('access',true)==='allow',input.id)
        : await factory.replies.approve(member,channel,rid!);
      const t=await factory.replies.grantTarget(grant);
      const path=t.kind==='pull'?'pull':'issues';
      await reply(['**GitHub reply access** · '+(grant.approved?'Confirmed':'Awaiting confirmation'),
        (grant.allow?'Allow':'Withdraw')+' replies by <@'+grant.author+'> from <#'+channel+'>',
        '['+grant.repository+'#'+grant.number+'](<https://github.com/'+grant.repository+'/'+path+'/'+grant.number+'>) · GitHub bot '+t.bot,
        t.kind==='pull'?'Includes the PR timeline and its inline review threads.':'Includes the issue conversation.'].join('\n'),
        grant.approved?[]:[new ActionRowBuilder<ButtonBuilder>().addComponents(button('Confirm permission','grantreply',grant.id,ButtonStyle.Primary))]);
      return;
    }
    if((act==='sendreply' || act==='checkreply') && rid) {
      try {
        const p=replyCard(await factory.replies.deliver(member,channel,rid,act==='sendreply'));
        await reply(p.content,p.components);
      } catch(error) {
        const p=replyCard(await factory.replies.receipt(member,channel,rid));
        const reason=error instanceof Error ? error.message : 'GitHub reply delivery is unavailable.';
        await reply(p.content+'\n'+reason.slice(0,160),p.components);
      }
      return;
    }
    if(input.isChatInputCommand() && (cmd==='reply' || cmd==='receipt')) {
      const r=cmd==='reply' ?
        await factory.replies.draft(member,channel,input.options.getString('repository',true),input.options.getInteger('number',true),
          input.options.getInteger('inline'),input.options.getString('text',true),input.id) :
        await factory.replies.receipt(member,channel,input.options.getString('id',true));
      const p=replyCard(r);
      await reply(p.content,p.components);
      return;
    }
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
    const detail = input.isButton() && /^dx:factory:(subject|detail):/.test(input.customId);
    if (detail || (input.isChatInputCommand() && input.options.getSubcommand() === 'item')) {
      const parts = input.isButton() ? input.customId.split(':') : [];
      const mappingId = parts[3];
      const view = input.isChatInputCommand() ? (input.options.getString('view') ?? 'activity') : parts[4];
      const page = input.isChatInputCommand() ? (input.options.getInteger('page') ?? 1) : Number(parts[5]);
      if (!view || !['activity', 'ci', 'feedback','deployments'].includes(view))
        throw Error('Unknown Factory detail view.');
      const {
        publication,
        item,
        deployments, deploymentAccess, moreDeployments,
        actions,
        repository,
        more,
        workflows,
        moreWorkflows,
        feedback,
        moreFeedback
      } = input.isChatInputCommand()
        ? await factory.item(
            member,
            channel,
            input.options.getString('repository', true),
            input.options.getInteger('number', true),
            page,
            view
          )
        : await factory.postItem(member, channel, mappingId ?? '', page, view);
      const link =
        'https://github.com/' +
        repository +
        '/' +
        (item.kind === 'pull' ? 'pull' : 'issues') +
        '/' +
        item.number;
      const ci = view === 'ci';
      const lines = [
        ...(view === 'activity' ? ['**' + escapeMarkdown(item.title.slice(0, 220)) + '**'] : []),
        '[' +
          repository +
          '#' +
          item.number +
          '](<' +
          link +
          '>) · ' +
          (view==='deployments'?'Deployments':ci
            ? 'CI'
            : view === 'feedback'
              ? 'PR feedback'
              : item.state + ' · author ' + escapeMarkdown(item.author)),
        ...(item.head ? ['Head `' + item.head + '`'] : [])
      ];
      if (publication && view === 'activity') {
        const origin = publication.run.startsWith('issue-') ? 'issue' : 'Pipeline';
        lines.push('Published by this ' + origin + ' task · candidate `' + publication.head.slice(0, 12) + '`');
      }
      if(view==='deployments') {
        for(const d of deployments) {
          const environment=d.environment.replace(/[\s`]/gu,' ').slice(0,75);
          const commit='https://github.com/'+repository+'/commit/'+d.sha;
          lines.push('`'+environment+'` · **'+d.state.replaceAll('_',' ')+'** · deployment '+d.deploymentId+
            '\n['+d.sha.slice(0,12)+'](<'+commit+'>) · '+(d.sha===item.head?'current PR head':'different revision')+
            ' · '+d.basis+'\nGitHub user '+d.actor+' · <t:'+Math.floor(d.reported/1000)+':f>');
        }
        if(!deployments.length) lines.push(deploymentAccess?'No linked deployment events on this page.':
          (item.kind==='pull'?'Deployment imports are off for this mapping.':'Deployments appear on linked pull requests.'));
        if(moreDeployments)lines.push('More deployment events on page '+(page+1)+'.');
      } else if (view === 'feedback') {
        for (const row of feedback) {
          const review = row.kind === 'review';
          const anchor =
            { review: '#pullrequestreview-', inline: '#discussion_r', comment: '#issuecomment-' }[row.kind] +
            row.objectId;
          const author = row.author ? escapeMarkdown(row.author.slice(0, 50)) : 'Unknown author';
          const label = row.ambiguous
            ? 'Reported edits'
            : review
              ? row.state.replaceAll('_', ' ')
              : row.kind === 'inline'
                ? 'Code comment'
                : 'Comment';
          lines.push(`[${label}](<${link}${anchor}>) · ${author}`);
          if (row.ambiguous) {
            lines.push('Edits share a timestamp. Open the source for the latest text.');
            continue;
          }
          if (row.action === 'dismissed') lines.push('Dismissed by GitHub user ' + row.sender);
          else if (row.action === 'edited' && row.sender !== row.authorId)
            lines.push('Edited by GitHub user ' + row.sender);
          if (row.path) {
            const path = row.path.replace(/[\s`]/g, ' ');
            lines.push(
              '`' +
                (path.length > 65 ? '…' + path.slice(-64) : path) +
                '`' +
                (row.line
                  ? ' · line ' + row.line + (row.side ? ' (' + row.side.toLowerCase() + ')' : '')
                  : '') +
                (row.parent ? ' · reply to ' + row.parent : '')
            );
          }
          lines.push(
            row.head
              ? 'Reviewed `' +
                  row.head.slice(0, 12) +
                  '` · ' +
                  (row.head === item.head ? 'current head' : 'different head')
              : 'PR conversation'
          );
          if (row.excerpt) {
            const excerpt = row.excerpt.replace(/[\s`]+/g, ' ').trim();
            lines.push('> `' + (excerpt.length > 148 ? excerpt.slice(0, 147) + '…' : excerpt) + '`');
          }
        }
        if (!feedback.length)
          lines.push(
            item.head ? 'No reviews or comments on this page.' : 'PR feedback applies to pull requests.'
          );
        if (moreFeedback) lines.push('More feedback on page ' + (page + 1) + '.');
      } else if (ci) {
        for (const workflow of workflows) {
          const path = workflow.path.replace(/[`\r\n]/g, ' ');
          const label = path.length > 65 ? '…' + path.slice(-64) : path;
          const run = `https://github.com/${repository}/actions/runs/${workflow.runId}/attempts/${workflow.attempt}`;
          lines.push(
            `\`${label}\` · ${workflow.conclusion.replaceAll('_', ' ')} · [Run ${workflow.runId}, attempt ${workflow.attempt}](<${run}>)`
          );
        }
        if (!workflows.length)
          lines.push(
            item.head ? 'No CI results on this page for this head.' : 'CI applies to pull requests.'
          );
        if (moreWorkflows) lines.push('More workflows on page ' + (page + 1) + '.');
      } else {
        if (workflows.length && page === 1)
          lines.push(
            'CI · ' +
              workflows[0]!.conclusion.replaceAll('_', ' ') +
              ' · Open the CI view for workflow results.'
          );
        lines.push(
          ...actions.map(
            (a) =>
              a.action +
              (a.head ? ' · `' + a.head.slice(0, 12) + '`' : '') +
              ' · GitHub user ' +
              a.sender +
              ' · <t:' +
              Math.floor(a.sourceTime / 1000) +
              ':f>'
          )
        );
        if (more) lines.push('More activity on page ' + (page + 1) + '.');
      }
      const controls: ButtonBuilder[] = [];
      if (publication && swarm?.followups && factory.isOperator(member))
        controls.push(button('PR check-ins','prfollow','open:'+item.number));
      const retryButtons: ButtonBuilder[] = [];
      if (ci && publication?.channel === channel && item.head && swarm?.followups && factory.isOperator(member)) {
        const watch = swarm.followups.retryControl(member,channel,publication.run,publication.task,item.head);
        if (watch) {
          for (const w of workflows.filter(w => w.attempt === 1 && failedWorkflow(w.conclusion))) {
            const selection = workflowSelection(watch,item.head,w.runId);
            retryButtons.push(button('Retry run ' + w.runId, 'cireason', [item.number,w.runId,selection].join(':')));
          }
        }
      }
      const environmentLinks = deployments.filter(d=>d.environmentUrl).map(d=>new ButtonBuilder()
        .setStyle(ButtonStyle.Link).setLabel('Environment · status '+d.statusId).setURL(d.environmentUrl!));
      if (mappingId) {
        const next = (label: string, subview: string, target: number) =>
          button(label, 'detail', mappingId + ':' + subview + ':' + target);
        if (view !== 'activity') controls.push(next('Activity', 'activity', 1));
        if (item.kind === 'pull' && view !== 'ci') controls.push(next('CI', 'ci', 1));
        if (item.kind === 'pull' && view !== 'feedback')
          controls.push(next('Reviews and comments', 'feedback', 1));
        if(deploymentAccess && view!=='deployments')controls.push(next('Deployments','deployments',1));
        if (page > 1) controls.push(next('Previous', view, page - 1));
        if (ci ? moreWorkflows : view === 'feedback' ? moreFeedback : view==='deployments'?moreDeployments:more)
          controls.push(next('Next', view, page + 1));
      }
      await reply(
        lines.join('\n'),
        [controls.slice(0,5),controls.slice(5),retryButtons,environmentLinks].filter(row=>row.length).map(row=>new ActionRowBuilder<ButtonBuilder>().addComponents(...row))
      );
      return;
    }
    if (input.isChatInputCommand()) {
      const action = input.options.getSubcommand();
      const page = input.options.getInteger('page') ?? 1;
      if (action === 'status') {
        const { records, more } = await factory.view(member, channel, page);
        const lines = records.map(({ row, active, week, recent, posts }) => {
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
                (recent.length ? ' · ' + recent.map((n) => '#' + n).join(', ') : '') +
                (posts
                  ? '\nForum posts · ' +
                    posts.linked +
                    ' linked · ' +
                    posts.waiting +
                    ' waiting' +
                    (posts.unconfirmed ? ' (' + posts.unconfirmed + ' awaiting Discord confirmation)' : '')
                  : '')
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
      let s: FactoryChange;
      if (action === 'review')
        s = await factory.proposal(member, channel, input.options.getString('id', true));
      else if (action === 'onboard' || action === 'revoke')
        s = await factory.propose(
          member,
          channel,
          input.id,
          input.options.getString('repository', true),
          action,
          action === 'onboard' && ['posts', 'triage'].includes(input.options.getString('destination') ?? ''),
          action === 'onboard' && input.options.getString('destination') === 'triage'
        );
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
