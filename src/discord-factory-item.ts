import { ButtonBuilder, ButtonStyle, escapeMarkdown } from 'discord.js';
import { buttonRows, discordButton, pageButtons } from './components.js';
import { compact } from './render.js';
import type { Factory } from './factory.js';
import { factoryDetails } from './factory-overview.js';
import type { Swarm } from './swarm.js';
import { workflowSelection } from './pr-ci-retries.js';
import { failedWorkflow } from './github-workflow-retry.js';

export const factoryButton = (label: string, action: string, id: string, style = ButtonStyle.Secondary) =>
  discordButton(['dx', 'factory', action, id].join(':'), label, style);

type ItemDetails = Awaited<ReturnType<Factory['item']>>;
type View = (typeof factoryDetails)[number];

export const githubItemURL = (repo: string, kind: 'issue' | 'pull', number: number) =>
  'https://github.com/' + repo + '/' + (kind === 'pull' ? 'pull' : 'issues') + '/' + number;
const timestamp = (ms: number) => '<t:' + Math.floor(ms / 1000) + ':f>';
const pathLabel = (path: string) => '`' + (path.length > 65 ? '…' + path.slice(-64) : path) + '`';
const listed = <T>(rows: T[], empty: string, render: (row: T) => string | string[]) => rows.length ? rows.flatMap(render) : [empty];

function feedbackLines(row: ItemDetails['feedback'][number], link: string, head: string | null) {
  const anchor = { review: '#pullrequestreview-', inline: '#discussion_r', comment: '#issuecomment-' }[row.kind];
  const label = { review: row.state.replaceAll('_', ' '), inline: 'Code comment', comment: 'Comment' }[row.kind];
  const author = row.author ? escapeMarkdown(row.author.slice(0, 50)) : 'Unknown author';
  const lines = [`[${row.ambiguous ? 'Reported edits' : label}](<${link}${anchor}${row.objectId}>) · ${author}`];
  if (row.ambiguous) return [...lines, 'Edits share a timestamp. Open the source for the latest text.'];
  if (row.action === 'dismissed') lines.push('Dismissed by GitHub user ' + row.sender);
  else if (row.action === 'edited' && row.sender !== row.authorId) lines.push('Edited by GitHub user ' + row.sender);
  if (row.path) {
    const side = row.side ? ' (' + row.side.toLowerCase() + ')' : '';
    const line = row.line ? ' · line ' + row.line + side : '';
    lines.push(pathLabel(row.path.replace(/[\s`]/g, ' ')) + line + (row.parent ? ' · reply to ' + row.parent : ''));
  }
  lines.push(row.head ? 'Reviewed `' + row.head.slice(0, 12) + '` · ' + (row.head === head ? 'current head' : 'different head') : 'PR conversation');
  if (row.excerpt) lines.push('> `' + compact(row.excerpt.replace(/[\s`]+/g, ' ').trim(), 148) + '`');
  return lines;
}

function activityLines({ publication, workflows, actions }: ItemDetails, page: number) {
  const lines = [];
  if (publication) {
    const origin = publication.run.startsWith('issue-') ? 'issue' : 'Pipeline';
    lines.push('Published by this ' + origin + ' task · candidate `' + publication.head.slice(0, 12) + '`');
  }
  if (page === 1 && workflows[0]) lines.push('CI · ' + workflows[0].conclusion.replaceAll('_', ' ') + ' · Open the CI view for workflow results.');
  return lines.concat(actions.map(a => a.action + (a.head ? ' · `' + a.head.slice(0, 12) + '`' : '') +
    ' · GitHub user ' + a.sender + ' · ' + timestamp(a.sourceTime)));
}

export function factoryItemCard(detail: ItemDetails, view: View, page: number, mapping: string,
  member: string, channel: string, followups?: Swarm['followups']) {
  const { item, publication, repository, workflows, feedback, deployments, deploymentAccess } = detail;
  const link = githubItemURL(repository, item.kind, item.number), pull = item.kind === 'pull';
  const tabs = {
    activity: { label: 'Activity', items: 'activity', more: detail.more, available: true,
      heading: item.state + ' · author ' + escapeMarkdown(item.author), lines: () => activityLines(detail, page) },
    ci: { label: 'CI', items: 'workflows', more: detail.moreWorkflows, available: pull, heading: 'CI',
      lines: () => listed(workflows, item.head ? 'No CI results on this page for this head.' : 'CI applies to pull requests.', w => {
        const run = `https://github.com/${repository}/actions/runs/${w.runId}/attempts/${w.attempt}`;
        return pathLabel(w.path.replace(/[`\r\n]/g, ' ')) + ' · ' + w.conclusion.replaceAll('_', ' ') +
          ` · [Run ${w.runId}, attempt ${w.attempt}](<${run}>)`;
      }) },
    feedback: { label: 'Reviews and comments', items: 'feedback', more: detail.moreFeedback, available: pull, heading: 'PR feedback',
      lines: () => listed(feedback, item.head ? 'No reviews or comments on this page.' : 'PR feedback applies to pull requests.',
        row => feedbackLines(row, link, item.head)) },
    deployments: { label: 'Deployments', items: 'deployment events', more: detail.moreDeployments, available: deploymentAccess, heading: 'Deployments',
      lines: () => listed(deployments, deploymentAccess ? 'No linked deployment events on this page.' :
        pull ? 'Deployment imports are off for this mapping.' : 'Deployments appear on linked pull requests.', d => {
        const environment = d.environment.replace(/[\s`]/gu, ' ').slice(0, 75);
        const commit = `https://github.com/${repository}/commit/${d.sha}`;
        return '`' + environment + '` · **' + d.state.replaceAll('_', ' ') + '** · deployment ' + d.deploymentId +
          `\n[${d.sha.slice(0, 12)}](<${commit}>) · ${d.sha === item.head ? 'current PR head' : 'different revision'} · ${d.basis}` +
          '\nGitHub user ' + d.actor + ' · ' + timestamp(d.reported);
      }) }
  };
  const tab = tabs[view];
  const lines = [];
  if (view === 'activity') lines.push('**' + escapeMarkdown(item.title.slice(0, 220)) + '**');
  lines.push(`[${repository}#${item.number}](<${link}>) · ${tab.heading}`);
  if (item.head) lines.push('Head `' + item.head + '`');
  lines.push(...tab.lines());
  if (tab.more) lines.push('More ' + tab.items + ' on page ' + (page + 1) + '.');

  const controls: ButtonBuilder[] = [], retries: ButtonBuilder[] = [];
  if (publication && followups) {
    controls.push(factoryButton('PR check-ins', 'prfollow', 'open:' + item.number));
    if (view === 'ci' && publication.channel === channel && item.head) {
      const watch = followups.retryControl(member, channel, publication.run, publication.task, item.head);
      if (watch) for (const w of workflows.filter(w => w.attempt === 1 && failedWorkflow(w.conclusion))) {
        const selection = workflowSelection(watch, item.head, w.runId);
        retries.push(factoryButton('Retry run ' + w.runId, 'cireason', [item.number, w.runId, selection].join(':')));
      }
    }
  }
  if (mapping) {
    const next = (label: string, tab: View, target: number) => factoryButton(label, 'detail', [mapping, tab, target].join(':'));
    for (const key of factoryDetails) if (key !== view && tabs[key].available) controls.push(next(tabs[key].label, key, 1));
    controls.push(...pageButtons(page, tab.more, (label, n) => next(label, view, n), 1));
  }
  const links = deployments.flatMap(d => d.environmentUrl ? [new ButtonBuilder().setStyle(ButtonStyle.Link)
    .setLabel('Environment · status ' + d.statusId).setURL(d.environmentUrl)] : []);
  return { content: lines.join('\n'), components: buttonRows(controls.slice(0, 5), controls.slice(5), retries, links) };
}
