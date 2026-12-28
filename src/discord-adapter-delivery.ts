import { ChannelType, type ForumChannel, type ThreadChannel } from 'discord.js';
import { threadIn } from './discord-board-interaction.js';
import { discordThreadAccess } from './discord-decisions.js';
import { currentPublication } from './board-publication.js';
import type { BoardService } from './board-service.js';
import { taskStates } from './board.js';
import { replyReceipts } from './render.js';
import { discordNotFound, InactiveBoardPost, MissingThreadError } from './chat.js';
import type { Delivery } from './types.js';
import type { DiscordHost } from './discord-adapter-host.js';

type BoardTask = NonNullable<Delivery['boardTask']>;
type ThreadRequest = { id: string; activate: boolean; force: boolean; parentId?: string };
type Audience = { host: DiscordHost; board: BoardService; id: string; task: BoardTask };

async function fetchThread(host: Pick<DiscordHost, 'client' | 'config'>, { id, force, parentId }: ThreadRequest) {
  try {
    const fetched = await host.client.channels.fetch(id, { force });
    return threadIn(fetched, parentId || host.config.sessionForumId);
  }
  catch (error) {
    if (discordNotFound(error, 10003)) throw new MissingThreadError(id);
    throw error;
  }
}

/** A linked session lives in a post of `sessionForumId`; other parents are named explicitly. */
export async function findThread(host: Pick<DiscordHost, 'client' | 'config'>, request: ThreadRequest): Promise<ThreadChannel> {
  const channel = await fetchThread(host, request);
  if (channel?.guildId !== host.config.guildId) throw new Error('Linked Discord thread is unavailable or outside the configured channel');
  if (request.activate && channel.archived && !channel.locked) await channel.setArchived(false);
  return channel;
}

export async function runSessionAccess(host: Pick<DiscordHost, 'client' | 'config'>, member: string, id: string, mode: 'read' | 'write' = 'read') {
  if (!/^\d{1,20}$/.test(id) || id === host.config.sessionForumId) return false;
  return !!(await discordThreadAccess(host.client, host.config, { parentId: host.config.sessionForumId, owner: member, id, mode }));
}

async function runChannel(host: DiscordHost, id: string, run: NonNullable<Delivery['swarmRun']>) {
  const swarm = host.swarm;
  if (run.forum !== host.config.boardForumId || !swarm)
    {throw new InactiveBoardPost('Run post unavailable.');}
  let channel: ThreadChannel;
  try {
    channel = await host.channel(id, false, true, run.forum);
  } catch (error) {
    if (error instanceof MissingThreadError) throw new InactiveBoardPost('Run post unavailable.');
    throw error;
  }
  if (!(await swarm.runs.canPublish(run.id, id)))
    {throw new InactiveBoardPost('Run post unavailable.');}
  return channel;
}

async function openTaskPost({ host, board, id, task }: Audience) {
  try { return await host.channel(id, !replyReceipts.some(([source]) => task[source]), true, task.forum); }
  catch (error) {
    if (!(error instanceof MissingThreadError)) throw error;
    if (!board.sourceFenced()) board.unlink(id);
    throw new InactiveBoardPost('The linked task post was deleted');
  }
}

type AudienceCheck = (audience: Audience) => Promise<string | undefined>;

/** A correction made during a writer handoff is delivered only under that same handoff. */
function staleTicket(board: BoardService, task: BoardTask) {
  const ticket = task.contributor?.correction?.ticket;
  if (!ticket) return false;
  const handoff = board.writerHandoff();
  return handoff?.state !== 'native' || handoff.ticket !== ticket;
}

const authorCheck: AudienceCheck = async ({ host, board, id, task }) => {
  const author = task.contributor ?? task.audit;
  if (!author) return undefined;
  const {member,recordAfter} = author;
  const allowed = host.config.allowedUserIds.includes(member) && await board.postAccess(member,id,'write');
  const current = board.inThread(id);
  if (!allowed || current?.id !== task.id || current.recordAfter !== recordAfter || staleTicket(board, task))
    {return 'The reply author or original task post is unavailable.';}
  return undefined;
};

const managedReplyCheck: AudienceCheck = async ({ board, id, task }) => {
  const reply = task.managedReply;
  if (!reply) return undefined;
  if (board.inThread(id)?.recordAfter !== reply.recordAfter || !(await board.canDeliverManagedReply(task.id, reply.marker)))
    {return 'The native reply no longer has its original post.';}
  return undefined;
};

const decisionCheck: AudienceCheck = async ({ board, id, task }) => {
  if (task.decision && !(await board.decisions.canDeliver(task.decision.owner, task.decision.id, id, task.replyTo)))
    {return 'Decision delivery is unavailable for this owner, grant or message';}
  return undefined;
};

const planCheck: AudienceCheck = async ({ board, id, task }) => {
  if (task.plan && (!await board.postAccess(task.plan.owner,id,'write') ||
      board.tasks.inThread(id)?.recordAfter !== task.plan.recordAfter))
    {return 'The plan author or original post is unavailable';}
  return undefined;
};

const assignedCheck: AudienceCheck = async ({ board, task }) => {
  const assigned = task.assigned;
  if (assigned && !(await board.assigned.canDeliver(assigned.actor, task.id, assigned.scope, assigned.recordAfter)))
    {return 'The assigned worker or its original post is unavailable';}
  return undefined;
};

const publicationCheck: AudienceCheck = async ({ board, id, task }) => {
  const publication = task.publication;
  if (publication && !currentPublication(board, {task:task.id, post:id, boundary:publication.recordAfter, adoption:publication.adoption}))
    {return 'The original native publication audience is unavailable';}
  return undefined;
};

const audienceChecks = [authorCheck, managedReplyCheck, decisionCheck, planCheck, assignedCheck, publicationCheck];

async function syncStatusTag(channel: ThreadChannel, forum: ForumChannel, state: string) {
  const statuses = forum.availableTags.filter(tag => taskStates.some(known => known === tag.name.toLowerCase()));
  const desired = statuses.find(tag => tag.name.toLowerCase() === state);
  const tags = channel.appliedTags.filter(tagId => !statuses.some(tag => tag.id === tagId));
  if (desired && tags.length < 5) tags.push(desired.id);
  if (tags.length !== channel.appliedTags.length || tags.some(tagId => !channel.appliedTags.includes(tagId))) await channel.setAppliedTags(tags);
}

async function boardForum(host: DiscordHost, channel: ThreadChannel, id: string) {
  const forum = channel.parent ?? await host.client.channels.fetch(id);
  if (forum?.type !== ChannelType.GuildForum || forum.guildId !== host.config.guildId) throw new InactiveBoardPost('The configured board forum is unavailable');
  return forum;
}

async function taskChannel(host: DiscordHost, id: string, task: BoardTask) {
  const board = host.board;
  if (task.forum !== host.config.boardForumId || !board || board.inThread(id)?.id !== task.id)
    {throw new InactiveBoardPost('This task post is outside the configured board');}
  const audience = { host, board, id, task };
  const channel = await openTaskPost(audience);
  const forum = await boardForum(host, channel, task.forum);
  if (board.inThread(id)?.id !== task.id) throw new InactiveBoardPost('This task post was detached');
  for (const check of audienceChecks) {
    const problem = await check(audience);
    if (problem) throw new InactiveBoardPost(problem);
  }
  if (task.entry === undefined) await syncStatusTag(channel, forum, task.state);
  return channel;
}

export async function deliveryChannel(host: DiscordHost, id: string, delivery: Delivery): Promise<ThreadChannel> {
  if (delivery.swarmRun) return runChannel(host, id, delivery.swarmRun);
  const task = delivery.boardTask;
  if (!task) return host.channel(id);
  return taskChannel(host, id, task);
}
