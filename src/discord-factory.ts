import { threadIn } from './discord-board-interaction.js';
import { countLabel } from './render.js';
import { textModal, actionRow, buttonRows, pageButtons, textInput } from './components.js';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags, TextInputStyle, type ModalSubmitInteraction,
  escapeMarkdown,
  type ButtonInteraction,
  type ChatInputCommandInteraction
} from 'discord.js';
import type { CIRetry } from './pr-ci-retries.js';
import { factoryButton as button, factoryItemCard, githubItemURL } from './discord-factory-item.js';
import { factoryDetails, factoryViews, type FactoryView } from './factory-overview.js';
import type { Factory, FactoryChange } from './factory.js';
import type { FactoryReply } from './factory-replies.js';
import type { Swarm } from './swarm.js';

export { factoryCommands } from './discord-commands.js';

function replyCard(r:FactoryReply) {
  const page = githubItemURL(r.repository, r.kind, r.number);
  const destination=r.parent ? 'Inline review #'+r.parent : (r.kind==='issue'?'Issue':'PR')+' timeline';
  const status=r.delivered?'Delivered':r.declined?'Declined by GitHub':r.attempted?'Awaiting GitHub confirmation':
    r.retryAt>Date.now()?'Rate limited':'Ready to send';
  const text=['**GitHub reply** · '+status,
    '['+r.repository+'#'+r.number+' · '+destination+'](<'+page+(r.parent?'#discussion_r'+r.parent:'')+'>)',
    r.body,'— Discord member '+r.author,
    'GitHub bot '+r.bot+' · Reply ID `'+r.id+'`'];
  if(r.remote && r.delivered) text.push('[Open delivered reply](<'+page+(r.parent?'#discussion_r':'#issuecomment-')+r.remote+'>)');
  return {content:text.join('\n\n'),components:r.delivered || r.declined ? [] :
    [actionRow(r.attempted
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
  const controls = !s.decision && operator ? [
    button('Approve ' + (s.action === 'onboard' ? 'mapping' : 'withdrawal'), 'accept', s.id, ButtonStyle.Primary),
    button('Decline', 'decline', s.id)
  ] : [];
  return { content: text.join('\n'), components: buttonRows(controls) };
}

function issueWorkPreview({ draft, issue }: Awaited<ReturnType<Factory['proposeIssueWork']>>) {
  return { content: [
    '**Implement ' + issue.repository + '#' + issue.ref.number + '** · ' + draft.kind,
    escapeMarkdown(draft.scope), 'Run `' + draft.command + '` at base `' + issue.revision + '`.',
    'Two workers receive the issue and agreed scope in separate writable checkouts. The candidate patch, check results and review go to <#' +
      draft.channel + '>. Everyone who can read this post can download the code change.'
  ].join('\n'), components: [actionRow(button('Start implementation and review', 'issuework', draft.id, ButtonStyle.Primary))] };
}
function issueTriagePreview(issue: Awaited<ReturnType<Factory['prepareTriage']>>, channel: string) {
  return { content: '**Triage ' + issue.repository + '#' + issue.ref.number + '** · ' + escapeMarkdown(issue.title.slice(0, 180)) +
    '\nSend the signed issue description to a read-only worker at `' + issue.revision + '`. ' +
    'The linked session can show the description. The answer and source citations go to <#' + channel + '>.',
    components: [actionRow(button('Start triage', 'triage', issue.token, ButtonStyle.Primary))] };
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
    components: [actionRow(button('Confirm draft PR', 'issuepull', p.token, ButtonStyle.Primary))]
  };
}

export async function interactIssueControl(input: ButtonInteraction | ModalSubmitInteraction, factory: Factory | undefined,
  forum: string | undefined, swarm?: Pick<Swarm, 'resumeIssueReview' | 'issuePulls'>) {
  const [, , , id, epoch, action] = input.customId.split(':');
  const member = input.user.id, channel = input.channelId;
  if (!factory || !channel || !threadIn(input.channel, forum) ||
      !factory.currentIssueControl(channel, id ?? '', Number(epoch), action ?? '')) {
    await input.reply({ content: 'This issue control is out of date. Open the current task card.', flags: MessageFlags.Ephemeral });
    return;
  }
  if (input.isButton() && action === 'implement' && factory.isOperator(member)) {
    const scope = textInput('scope', 'Agreed change', 500, TextInputStyle.Paragraph);
    const command = textInput('check', 'Local regression command', 240).setPlaceholder('bun test tests/totals.test.ts');
    await input.showModal(textModal(input.customId, 'Implement with independent review', scope, command));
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
  return {content: lines.join('\n'), components: buttonRows(controls)};
}

export async function interactWorkflowRetry(input: ButtonInteraction | ChatInputCommandInteraction | ModalSubmitInteraction,
  factory: Factory | undefined, forum: string | undefined, follows?: Swarm['followups']) {
  const member = input.user.id, channel = input.channelId;
  if (!forum || !channel || !follows || !factory?.isOperator(member) || !threadIn(input.channel, forum)) {
    await input.reply({content:'Workflow retries are unavailable in this post.',flags:MessageFlags.Ephemeral});
    return;
  }
  if (input.isButton() && input.customId.startsWith('dx:factory:cireason:')) {
    const reason = textInput('reason', 'Why is this failure flaky or unrelated?', 300, TextInputStyle.Paragraph);
    await input.showModal(textModal(input.customId, 'Review a workflow retry', reason));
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
  const clicked = input.isButton() ? input : undefined;
  const parts = clicked?.customId.split(':') ?? [];
  const [namespace, section, act = '', rid = ''] = parts;
  const control = namespace === 'dx' && section === 'factory' && parts.length >= 4 ? act : undefined;
  if (clicked && control !== 'subject') await clicked.deferUpdate();
  else await input.deferReply({ flags: MessageFlags.Ephemeral });
  const reply = async ({ content, components = [] }: { content: string; components?: ActionRowBuilder<ButtonBuilder>[] }) => {
    if (factory && !factory.receiverOnline) content = 'GitHub webhook listener offline · retrying on the host.\n' + content;
    await input.editReply({ content, components, allowedMentions: { parse: [] } });
  };
  const channel = input.channelId,
    member = input.user.id;
  const command = input.isChatInputCommand() ? { name: input.options.getSubcommand(), options: input.options } : undefined;
  const overview = command?.name === 'overview' || control === 'overview';
  const inPost = threadIn(input.channel, forum);
  if (!factory || !forum || !channel || (!inPost && !(overview && channel === forum))) {
    return await reply({ content: 'Open an adopted post in the configured Factory forum.' });
  }
  try {
    if (command?.name === 'revise-pr' || control === 'revision' || control === 'stoprevision') {
      if (!swarm?.revisions) throw Error('The revision supervisor is unavailable.');
      const r=command
        ? await swarm.revisions.propose(member,channel,command.options.getInteger('number',true),command.options.getString('scope',true),command.options.getString('check',true))
        : control === 'stoprevision'
          ? await swarm.revisions.stop(member,channel,rid)
          : await swarm.revisions.confirm(member,channel,rid);
      const text=['**PR revision · #'+r.number+'** · '+r.state,
        (r.fingerprint?'Work on the observed feedback':'Wait for the first failing check or request for changes')+' at commit `'+r.head+'`. An implementer and an independent reviewer will receive current GitHub review excerpts, the scope and the test below. Their linked sessions can show those excerpts. This forum can see their task and patch. An accepted patch updates this same GitHub PR and posts a review receipt for repository readers.',
        escapeMarkdown(r.change), 'Test · `'+r.command+'`',
        ...(r.post?['Work post <#'+r.post+'>']:[]),...(r.detail?[escapeMarkdown(r.detail).slice(0,350)]:[])];
      return await reply({ content: text.join('\n'), components: r.state==='draft'?[actionRow(button(r.fingerprint?'Start paired revision':'Arm paired revision','revision',r.id,ButtonStyle.Primary))]:[] });
    }
    if (command?.name === 'follow-pr' || control === 'prfollow') {
      if (!swarm?.followups) throw Error('The PR check-in supervisor is unavailable.');
      const [, , , action, n, token] = parts;
      const number = command ? command.options.getInteger('number', true) : Number(n);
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
      const controls: [string, string][] = panel.state === 'watching' ? [['Check now','check'],['Stop check-ins','stop']] :
        panel.state === 'merged' ? [] : [[panel.state === 'closed' ? 'Follow if reopened' : 'Start check-ins','start']];
      const buttons=controls.map(([label,act]) => button(label,'prfollow',[act,number,panel.token].join(':')));
      const revision=await swarm.revisions?.latest(member,channel,number);
      if(revision) {
        lines.push('Paired revision · '+revision.state+(revision.post?' · <#'+revision.post+'>':'')+
          (revision.detail?' · '+escapeMarkdown(revision.detail).slice(0,200):''));
        if(['waiting','preparing','posting','launching','running','publishing'].includes(revision.state))
          buttons.push(button('Stop revision','stoprevision',revision.id));
      }
      return await reply({ content: lines.join('\n'), components: buttonRows(buttons) });
    }
    if (command?.name === 'pull-request') {
      return await reply(issuePullPreview(await factory.reviewedIssue(member, channel), swarm?.issuePulls));
    }
    if (control === 'issuepull') {
      if (!swarm?.issuePulls) throw Error('The publication supervisor is unavailable.');
      return await reply({ content: await swarm.issuePulls.approve(member, channel, rid) });
    }
    if (command?.name === 'resume-review') {
      if (!swarm) throw Error('The swarm supervisor is unavailable.');
      const hash = await swarm.resumeIssueReview(member, input.id, channel);
      return await reply({ content: 'Accepted independent review of the original candidate `' + hash + '`.' });
    }
    if (command?.name === 'implement') {
      return await reply(issueWorkPreview(await factory.proposeIssueWork(member, channel, input.id,
        command.options.getString('scope', true), command.options.getString('check', true))));
    }
    if (control === 'issuework') {
      const { draft, ref } = await factory.confirmIssueWork(member, channel, rid);
      if (!swarm) throw Error('The swarm supervisor is unavailable.');
      await swarm.launch(member, 'factory-implement-' + draft.id, channel, draft.task, draft.epoch, draft.version,
        'issue-work', undefined, undefined, ref);
      return await reply({ content: 'Accepted implementation and independent review for this issue.' });
    }
    if (command?.name === 'triage' || control === 'triage') {
      const issue = await factory.prepareTriage(member, channel);
      if (!command) {
        if (issue.token !== rid) throw Error('The issue, worker settings or task changed. Preview triage again.');
        if (!swarm) throw Error('The swarm supervisor is unavailable.');
        await swarm.launch(member, input.id, channel, issue.task, issue.epoch, issue.version,
          'triage', undefined, undefined, issue.ref);
        await reply({ content: 'Started read-only triage for ' + issue.repository + '#' + issue.ref.number + '.' });
      } else {
        await reply(issueTriagePreview(issue, channel));
      }
      return;
    }
    if(command?.name === 'deployment-access' || (act==='deploypolicy' && rid)) {
      const {change,repository}=await factory.deploymentPolicy(member,channel,command
        ? {repository:command.options.getString('repository',true),enabled:command.options.getString('access',true)==='enable',request:input.id}
        : {id:rid});
      return await reply({ content: ['**GitHub deployments** · '+(change.revision===null?'Awaiting confirmation':'Confirmed'),
        '`'+repository+'` · mapping in <#'+channel+'>',
        change.enabled?'Import new deployment events. Readers of a linked PR can see its environment, environment link, state, commit and reporting GitHub identity in its private details.':
          'Stop imports and close access to deployment records from this approval.'].join('\n'),
        components: change.revision===null?[actionRow(button('Confirm '+(change.enabled?'imports':'withdrawal'),'deploypolicy',change.id,ButtonStyle.Primary))]:[] });
    }
    if (command?.name === 'reply-access' || (act==='grantreply' && rid)) {
      const grant=command
        ? await factory.replies.propose(member,channel,command.options.getString('repository',true),command.options.getInteger('number',true),
          command.options.getUser('author',true).id,command.options.getString('access',true)==='allow',input.id)
        : await factory.replies.approve(member,channel,rid);
      const t=await factory.replies.grantTarget(grant);
      const link = githubItemURL(grant.repository, t.kind, grant.number);
      return await reply({ content: ['**GitHub reply access** · '+(grant.approved?'Confirmed':'Awaiting confirmation'),
        (grant.allow?'Allow':'Withdraw')+' replies by <@'+grant.author+'> from <#'+channel+'>',
        '['+grant.repository+'#'+grant.number+'](<'+link+'>) · GitHub bot '+t.bot,
        t.kind==='pull'?'Includes the PR timeline and its inline review threads.':'Includes the issue conversation.'].join('\n'),
        components: grant.approved?[]:[actionRow(button('Confirm permission','grantreply',grant.id,ButtonStyle.Primary))] });
    }
    if((act==='sendreply' || act==='checkreply') && rid) {
      try {
        await reply(replyCard(await factory.replies.deliver(member, channel, rid, act === 'sendreply')));
      } catch(error) {
        const p=replyCard(await factory.replies.receipt(member,channel,rid));
        const reason=error instanceof Error ? error.message : 'GitHub reply delivery is unavailable.';
        await reply({ ...p, content: p.content + '\n' + reason.slice(0, 160) });
      }
      return;
    }
    if(command?.name === 'reply' || command?.name === 'receipt') {
      const r=command.name === 'reply' ?
        await factory.replies.draft(member,channel,command.options.getString('repository',true),command.options.getInteger('number',true),
          command.options.getInteger('inline'),command.options.getString('text',true),input.id) :
        await factory.replies.receipt(member,channel,command.options.getString('id',true));
      return await reply(replyCard(r));
    }
    if (overview) {
      const view = (
        command ? (command.options.getString('view') ?? 'recent') : parts[3]
      ) as FactoryView;
      const page = command ? (command.options.getInteger('page') ?? 1) : Number(parts[4]);
      const { counts, rows, more } = await factory.overview(member, channel, view, page);
      const heading = { repositories: 'Repositories', recent: 'Recent work', 'open-pulls': 'Open pull requests' }[view];
      const text = [
        '**Factory** · ' + countLabel(counts.repositories, 'repository', 'repositories') + ' · ' + countLabel(counts.openPulls, 'open PR'),
        'Last 7 days · ' + countLabel(counts.events, 'delivery', 'deliveries') + ' · ' + countLabel(counts.subjects, 'active item'),
        '',
        heading + ' · page ' + page,
        ...rows.map(r => '`' + r.repository + (r.number ? '#' + r.number : '') + '` · <#' + r.channel + '>' +
          (r.title ? '\n' + escapeMarkdown(r.title.slice(0, 70)) + ' · ' + r.state : ''))
      ];
      if (!rows.length) text.push('No matching work on this page.');
      const tabLabels = { repositories: 'Repositories', recent: 'Recent work', 'open-pulls': 'Open PRs' };
      const buttons = factoryViews.filter(v => v !== view).map(v => button(tabLabels[v], 'overview', v + ':1'));
      buttons.push(...pageButtons(page, more, (label, n) => button(label, 'overview', view + ':' + n), 1));
      return await reply({ content: text.join('\n'), components: [actionRow(...buttons)] });
    }
    const detail = control === 'subject' || control === 'detail';
    if (detail || command?.name === 'item') {
      const mappingId = rid;
      const selected = command ? (command.options.getString('view') ?? 'activity') : parts[4];
      const view = factoryDetails.find(key => key === selected);
      const page = command ? (command.options.getInteger('page') ?? 1) : Number(parts[5]);
      if (!view) throw Error('Unknown Factory detail view.');
      const item = command
        ? await factory.item(member, channel, command.options.getString('repository', true), command.options.getInteger('number', true), page, view)
        : await factory.postItem(member, channel, mappingId, page, view);
      const followups = item.publication && swarm?.followups && factory.isOperator(member) ? swarm.followups : undefined;
      return await reply(factoryItemCard(item, view, page, mappingId, member, channel, followups));
    }
    let change: FactoryChange;
    if (command) {
      const action = command.name;
      const page = command.options.getInteger('page') ?? 1;
      if (action === 'status') {
        const { records, more } = await factory.view(member, channel, page);
        const lines = records.map(({ row, active, week, recent, posts }) => {
          if (!row.decision)
            return '`' + row.repository + '` · ' + row.action + ' requested\nProposal `' + row.id + '`';
          const state = row.action === 'revoke' ? 'withdrawn' : active ? 'active' : 'inactive';
          const summary = ['`' + row.repository + '` · ' + state];
          if (active) {
            summary.push(countLabel(week.events, 'event') + ' on ' + countLabel(week.subjects, 'item') + ' received in 7 days' +
              (recent.length ? ' · ' + recent.map(n => '#' + n).join(', ') : ''));
            if (posts) summary.push(`Forum posts · ${posts.linked} linked · ${posts.waiting} waiting` +
              (posts.unconfirmed ? ` (${posts.unconfirmed} awaiting Discord confirmation)` : ''));
          }
          return summary.join('\n');
        });
        const buttons = records
          .filter((r) => !r.row.decision)
          .map(({ row }) => button('Review ' + row.repository.slice(0, 69), 'show', row.id));
        return await reply({
          content: [
            '**Factory** · page ' + page,
            ...(lines.length ? lines : ['No mappings or pending requests on this page.']),
            ...(more ? ['More mappings on page ' + (page + 1) + '.'] : [])
          ].join('\n\n'),
          components: buttonRows(buttons)
        });
      }
      if (action === 'review') change = await factory.proposal(member, channel, command.options.getString('id', true));
      else if (action === 'onboard' || action === 'revoke') {
        const repository = command.options.getString('repository', true);
        const destination = action === 'onboard' ? command.options.getString('destination') : null;
        change = await factory.propose(member, channel, input.id, repository, action,
          destination === 'posts' || destination === 'triage', destination === 'triage');
      } else throw Error('Unknown Factory action.');
    } else {
      if (!rid) throw Error('Unknown Factory control.');
      switch (act) {
        case 'show': change = await factory.proposal(member, channel, rid); break;
        case 'accept': case 'decline': change = await factory.review(member, channel, rid, act === 'accept'); break;
        default: throw Error('Unknown Factory control.');
      }
    }
    await reply(preview(change, factory.isOperator(member)));
  } catch (error) {
    await reply({ content: error instanceof Error ? error.message : 'Factory request failed.' });
  }
}
