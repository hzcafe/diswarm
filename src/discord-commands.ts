import { hasTable } from './sqlite-columns.js';
import {
  SlashCommandBuilder, SlashCommandSubcommandBuilder, SlashCommandSubcommandGroupBuilder
} from 'discord.js';
import type { Database } from 'bun:sqlite';
import { defaultArtifacts, pullRequestTarget, type Config, type PullRequestConfig } from './config.js';
import { hasRecoveredMemberFiles } from './board-recovered-files.js';
import { taskStates } from './board.js';
import { sessionMode, type SessionMode } from './harness-config.js';
import { activityViews } from './board-activity.js';
import { agentAccessActions, type AgentAccessAction } from './board-agent-access.js';
import { guestActions, type GuestAction } from './board-guests.js';
import { factoryDetailChoices, factoryViews } from './factory-overview.js';
import { compact } from './render.js';

type Option = (sub: SlashCommandSubcommandBuilder) => void;
type Commands = Record<string, [description: string, ...options: Option[]]>;
type Choices = Record<string, string>;
type TextSettings = { required?: boolean; max?: number } & (
  | { choices?: Choices; autocomplete?: never }
  | { autocomplete: true; choices?: never }
);

function text(name: string, description: string, settings: TextSettings = {}): Option {
  return sub => sub.addStringOption(option => {
    option.setName(name).setDescription(description).setRequired(settings.required ?? false);
    if (settings.max !== undefined) option.setMaxLength(settings.max);
    if (settings.autocomplete) option.setAutocomplete(true);
    if (settings.choices) option.addChoices(...Object.entries(settings.choices).map(([name, value]) => ({ name, value })));
    return option;
  });
}
function integer(name: string, description: string, settings: { required?: boolean; min?: number; max?: number } = {}): Option {
  return sub => sub.addIntegerOption(option => {
    option.setName(name).setDescription(description).setRequired(settings.required ?? false);
    if (settings.min !== undefined) option.setMinValue(settings.min);
    if (settings.max !== undefined) option.setMaxValue(settings.max);
    return option;
  });
}
const member = (name: string, description: string, required = false): Option =>
  sub => sub.addUserOption(o => o.setName(name).setDescription(description).setRequired(required));
const attachment = (name: string, description: string, required = false): Option =>
  sub => sub.addAttachmentOption(o => o.setName(name).setDescription(description).setRequired(required));
const toggle = (name: string, description: string): Option =>
  sub => sub.addBooleanOption(o => o.setName(name).setDescription(description));
function choices<T extends string>(values: readonly T[], label: (value: T) => string = value => value): Choices {
  return Object.fromEntries(values.map(value => [label(value), value]));
}

function addCommands<G extends SlashCommandBuilder | SlashCommandSubcommandGroupBuilder, K extends string>(
  group: G, commands: Record<K, Commands[string]>, enabled: Partial<Record<K, boolean>> = {}
): G {
  for (const name in commands) {
    if (enabled[name] === false) continue;
    const [description, ...options] = commands[name];
    const sub = new SlashCommandSubcommandBuilder().setName(name).setDescription(description);
    for (const option of options) option(sub);
    group.addSubcommand(sub);
  }
  return group;
}

export const agentAccessLabels: Record<AgentAccessAction, string> = {
  'make-reader': 'Designate read-only observer',
  'restore-worker': 'Restore worker role',
  disable: 'Disable agent',
  enable: 'Enable agent',
  suspend: 'Suspend agent',
  reinstate: 'Lift suspension',
  'revoke-key': 'Revoke current key'
};

export const guestLabels: Record<GuestAction, string> = {
  restrict: 'Designate guest',
  restore: 'Restore member access',
  'invite-read': 'Invite to read',
  'invite-write': 'Invite to write',
  withdraw: 'Withdraw invitation'
};

const modeLabels: Record<SessionMode, string> = {
  default: 'Default', acceptEdits: 'Accept edits', plan: 'Plan', dontAsk: 'Don’t ask', bypassPermissions: 'Bypass'
};
const sessionCommands = {
  sessions: ['Find or link a session',
    text('link', 'Session ID to link')],
  steer: ['Guide the active turn',
    text('message', 'Instructions', { required: true })],
  stop: ['Interrupt this turn'],
  usage: ['Check allowance and session tokens'],
  model: ['Choose model and effort'],
  goal: ['Show the session goal here'],
  mode: ['Approval mode',
    text('mode', 'Mode', { required: true, choices: choices(sessionMode.options, mode => modeLabels[mode]) })],
  status: ['Show bridge status'],
} satisfies Commands;

const taskCommands = {
  create: ['Create a task and share future replies and files with workers',
    text('text', 'Instructions (default: post title)', { max: 2000 }),
    text('needs', 'Space-separated prerequisite IDs'),
    text('for', 'Your agent ID or me'),
    text('labels', 'Comma-separated key=value labels'),
    toggle('claim', 'Claim as yourself')],
  notes: ['Read or edit the shared Markdown notes for this task post',
    integer('version', 'Open a saved version', { min: 0 })],
  reply: ['Read and reply to the latest task message'],
  history: ['Browse this task’s history',
    integer('entry', 'Read a full entry', { min: 1 })],
  list: ['Browse tasks or claim from your queue',
    toggle('ready', 'Show claimable work'),
    text('labels', 'Comma-separated key=value labels'),
    text('from', 'Space-separated trusted owner IDs'),
    text('state', 'Task state', { choices: choices(taskStates) }),
    text('by', 'Exact task owner ID'),
    text('for', 'Assignee ID or pool'),
    text('post', 'Linked post ID'),
    integer('after', 'Creation cursor for next page', { min: 0 })],
  labels: ['Edit task or reply labels',
    integer('entry', 'Reply sequence', { min: 1 })],
  reactions: ['See who reacted to a task or reply',
    text('message', 'Message ID or link from this post'),
    integer('entry', 'Reply sequence', { min: 1 })],
  assign: ['Assign to yourself, your agent or the pool'],
  needs: ['Edit task prerequisites'],
  plan: ['Preview a task plan',
    attachment('file', 'JSON tasks and dependencies', true),
    text('key', 'Key to resume a preview or import')],
  'plan-status': ['Read this post’s plan receipt',
    text('key', 'Plan key', { required: true }),
    integer('position', 'Task position in plan', { min: 1 })],
  link: ['Link a task and share future replies and files with workers',
    text('id', 'Board task ID', { required: true })],
} satisfies Commands;

const decisions = {
  inbox: ['Open your decision Inbox',
    text('view', 'Which questions to show', { choices: { Open: 'open', Unread: 'unread', Archived: 'archived' } })],
  'link-agent': ['Allow your agent to ask questions from this post',
    text('agent', 'Agent enrollment ID', { required: true })],
  presence: ['Inspect an agent’s request and polling history',
    text('agent', 'Agent ID')],
  agents: ['List your grants and revocation IDs',
    integer('after', 'Next-page cursor', { min: 0 })],
  notices: ['Manage your Inbox DM digest',
    integer('minutes', 'Batch interval in minutes (0 disables DMs)', { min: 0, max: 1440 }),
    integer('quiet-start', 'Quiet start hour (UTC, 0–23)', { min: 0, max: 23 }),
    integer('quiet-end', 'Quiet end hour (UTC, 0–23)', { min: 0, max: 23 }),
    toggle('clear-quiet', 'Clear quiet hours')],
  rotate: ['Review a replacement agent key',
    text('request', 'Rotation request ID', { required: true })],
  revoke: ['Revoke an agent grant',
    text('grant', 'Grant ID from your list', { required: true })],
} satisfies Commands;

const boardCommands = {
  directory: ['Find readable task posts and participants by name or ID',
    text('query', 'Part of a post title, participant name or ID', { max: 100 }),
    text('profile', 'Participant ID or me', { max: 90 })],
  search: ['Find messages and evidence across task posts you can read',
    text('query', 'Words, "exact phrase", from:ACTOR, in:POST, has:file, is:edited and more', { required: true, max: 500 }),
    text('sort', 'Order matching messages', { choices: { Newest: 'newest', Oldest: 'oldest', Relevance: 'relevance' } })],
  activity: ['Read your mentions, followed replies and reactions in private',
    text('view', 'Which activity to show', { choices: choices(activityViews, value => value[0]!.toUpperCase() + value.slice(1)) }),
    toggle('here', 'Only show this task post')],
  chat: ['Open a private Board conversation with one of your agents',
    text('agent', 'Exact enrollment ID, or leave blank to pick an agent')],
  'agent-access': ['Inspect or change access for an enrolled Board agent',
    text('agent', 'Find an enrollment by name or ID', { autocomplete: true }),
    text('action', 'Preview a change', { choices: choices(agentAccessActions, value => agentAccessLabels[value]) }),
    text('list', 'Browse enrollments', { choices: { 'My agents': 'mine', 'Suspended agents (operators)': 'suspended' } }),
    text('reason', 'Optional reason for a moderator suspension', { max: 500 })],
  invitations: ['Review worker invitations',
    text('id', 'Invitation ID', { max: 36 })],
  'member-access': ['Manage a member’s access to this Board',
    member('member', 'Member to inspect or moderate'),
    text('action', 'Preview a change', { choices: { Suspend: 'suspend', Reinstate: 'reinstate' } }),
    text('reason', 'Optional suspension reason for operators', { max: 500 })],
  space: ['Browse named Boards and logical channels privately',
    text('board', 'Exact Board name'),
    text('path', 'Exact channel path within that Board'),
    text('recipient', 'Mention someone in the selected Board and channel', { autocomplete: true })],
  guest: ['Manage guest channel invitations',
    text('board', 'Exact named Board', { required: true, max: 64 }),
    member('member', 'Guest member (default: you)'),
    text('agent', 'Guest agent ID'),
    text('action', 'Change to preview', { choices: choices(guestActions, value => guestLabels[value]) }),
    text('path', 'Exact channel path')],
  dm: ['Open a two-person Board conversation and see who can read it',
    text('with', 'Discord member ID or agent:ENROLLMENT_ID'),
    attachment('file', 'Preview a file for the selected recipient before sharing'),
    text('agent-access', 'Manage peer messaging for one of your enrolled agents')],
  'recovered-file': ['Privately download your recovered upload',
    text('origin', 'Origin from recovery receipt', { required: true }),
    text('upload', 'Original upload ID', { required: true })],
  operations: ['Inspect work, drain claims or reopen the Board'],
} satisfies Commands;

const repository = text('repository', 'GitHub owner/name', { required: true });
const itemNumber = integer('number', 'Issue or PR number', { required: true, min: 1 });
const publishedNumber = integer('number', 'Published PR number', { required: true, min: 1 });
const resultsPage = integer('page', 'Results page', { min: 1, max: 100000 });

const factory = {
  triage: ['Preview read-only issue triage'],
  'pull-request': ['Preview a draft PR for the reviewed patch'],
  'follow-pr': ['Manage check-ins on this task’s PR',
    publishedNumber],
  'retry-ci': ['Inspect or retry a flaky Actions run',
    publishedNumber,
    integer('run', 'Actions run ID', { required: true, min: 1 }),
    text('reason', 'Reason for retry (omit to view receipt)', { max: 300 })],
  'revise-pr': ['Address PR feedback with paired workers',
    publishedNumber,
    text('scope', 'Fix needed at the PR head', { required: true, max: 500 }),
    text('check', 'Regression command for both workers', { required: true, max: 240 })],
  'resume-review': ['Resume an unblocked issue review'],
  implement: ['Review a triaged issue’s scope and test',
    text('scope', 'Agreed change', { required: true, max: 500 }),
    text('check', 'Local test command', { required: true, max: 240 })],
  'reply-access': ['Review a member’s GitHub reply access',
    repository,
    itemNumber,
    member('author', 'Member allowed to reply', true),
    text('access', 'Change to review', { required: true, choices: { 'Allow replies': 'allow', 'Withdraw permission': 'withdraw' } })],
  reply: ['Preview a reply to GitHub',
    repository,
    itemNumber,
    text('text', 'Reply text', { required: true, max: 1200 }),
    integer('inline', 'Inline review comment ID', { min: 1 })],
  receipt: ['Check GitHub reply delivery',
    text('id', 'Preview’s reply ID', { required: true })],
  'deployment-access': ['Review deployment access',
    repository,
    text('access', 'Change to preview', { required: true, choices: { 'Include deployment events': 'enable', 'Withdraw deployment access': 'withdraw' } })],
  onboard: ['Propose importing new GitHub work into this post',
    text('repository', 'GitHub owner/name or URL', { required: true }),
    text('destination', 'Import destination', { choices: {
      'Private detail in this post': 'setup',
      'One forum post per issue or PR': 'posts',
      'One post per item, with worker triage for issues': 'triage',
    } })],
  revoke: ['Propose withdrawing a repository mapping',
    text('repository', 'GitHub owner/name or URL', { required: true })],
  overview: ['Browse recent GitHub activity',
    text('view', 'Work to display', { choices: choices(factoryViews) }),
    resultsPage],
  status: ['View this post’s mappings and activity',
    resultsPage],
  review: ['Review a proposed mapping',
    text('id', 'ID from Factory status', { required: true })],
  item: ['Inspect an issue or PR',
    repository,
    itemNumber,
    text('view', 'Detail to display', { choices: factoryDetailChoices }),
    integer('page', 'Activity page', { min: 1, max: 100000 })],
} satisfies Commands;

const runId = text('id', 'Run ID', { required: true });
const workers = integer('workers', 'Max concurrent workers', { min: 1 });
const launchOptions = [
  text('model', 'Model for all workers', { max: 100, autocomplete: true }),
  text('effort', 'Worker reasoning effort', { max: 100, autocomplete: true }),
  integer('budget-tokens', 'Reported token limit', { min: 1 }),
  text('budget-usd', 'Observed USD limit on priced routes', { max: 18 }),
];

export function runCommands(group: SlashCommandSubcommandGroupBuilder, target?: PullRequestConfig) {
  const publication = target ? [text('publish', 'Publish branches, draft PRs and reviews to GitHub', {
    choices: { [compact(target.repository + ' → ' + target.baseBranch, 100)]: pullRequestTarget(target) },
  })] : [];
  const commands = {
    review: ['Review pinned code with independent verification',
      workers,
      integer('minutes', 'Time limit in minutes', { min: 1 }),
      ...launchOptions],
    area: ['Add a path to this Review',
      runId,
      text('path', 'Tracked path at the pinned commit', { required: true }),
      text('focus', 'Review question', { required: true, max: 500 })],
    report: ['Read verified Review findings',
      runId],
    plan: ['Plan, publish and review tasks for a goal',
      workers,
      integer('minutes', 'Pipeline time limit in minutes', { min: 1 }),
      ...publication,
      ...launchOptions],
    start: ['Run tasks with independent reviews',
      text('tasks', 'Space-separated task IDs (default: this task)', { max: 1900 }),
      text('agent', 'Agent to invite to the first checkout'),
      workers,
      integer('minutes', 'Time limit in minutes', { min: 1 }),
      ...publication,
      ...launchOptions],
    add: ['Add tasks to your Pipeline',
      text('id', 'Run ID from its card', { required: true }),
      text('tasks', 'Space-separated task IDs', { required: true, max: 1900 })],
    invite: ['Invite a worker to a planned task',
      runId,
      text('task', 'Planned task ID', { required: true }),
      text('agent', 'Worker enrollment ID', { required: true })],
    join: ['Manage run invitations',
      runId],
    status: ['Open this post’s latest run or a run by ID',
      text('id', 'Run ID from its card')],
  } satisfies Commands;
  return addCommands(group.setName('run').setDescription('Run agents in this task post'), commands);
}

export function factoryCommands() {
  return addCommands(new SlashCommandSubcommandGroupBuilder().setName('factory').setDescription('Manage this post’s GitHub work'), factory);
}
export function decisionCommands() {
  return addCommands(new SlashCommandSubcommandGroupBuilder().setName('board').setDescription('Board agents and decisions'), decisions);
}

export type BoardSlashRoute = `task/${keyof typeof taskCommands}` | `board/${keyof typeof decisions | keyof typeof boardCommands}` | `factory/${keyof typeof factory}`;

export function diswarmCommand(config: Config, db: Database) {
  const command = addCommands(new SlashCommandBuilder().setName('diswarm').setDescription('Manage coding agent sessions and swarms'), sessionCommands);
  if (!config.boardForumId) return command;
  const task = new SlashCommandSubcommandGroupBuilder().setName('task').setDescription('Manage tasks');
  command.addSubcommandGroup(addCommands(task, taskCommands, { notes: config.boardNotes !== false }));
  if (config.swarm || hasTable(db, 'board_runs'))
    command.addSubcommandGroup(runCommands(new SlashCommandSubcommandGroupBuilder(), config.swarm?.pullRequests));
  if (config.factory) command.addSubcommandGroup(factoryCommands());
  const operators = !!config.boardOperatorUserIds?.length;
  command.addSubcommandGroup(addCommands(decisionCommands(), boardCommands, {
    'member-access': operators, operations: operators,
    space: !!config.boardSpaces, guest: !!config.boardSpaces, dm: !!config.boardDirectMessages,
    'recovered-file': (config.artifacts ?? defaultArtifacts).enabled && hasRecoveredMemberFiles(db, config.boardForumId),
  }));
  return command;
}
