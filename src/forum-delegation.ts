import type { ForumTask } from './forum-task.js';

export const mention = /^<@!?([1-9]\d{16,19})>$/;

function recipient(args: string[], bot: string, publisher?: string) {
  if (args[0] !== 'ask') return { inboxBot: bot };
  args.shift();
  const member = args.shift()?.match(mention)?.[1];
  if (!publisher || !member || new Set([publisher, bot, member]).size !== 3) return undefined;
  return { inboxBot: bot, inboxFor: member };
}

export function inboxTarget(args: string[], author: { actor: string; bot?: boolean }) {
  if (args[0] !== 'via') return {};
  args.shift();
  const bot = args.shift()?.match(mention)?.[1];
  return bot ? recipient(args, bot, author.bot ? author.actor : undefined) : undefined;
}

export function stopRelay(publisher: string, operator?: string, stopVia?: string) {
  if (!stopVia) return '';
  if (!operator || new Set([publisher, operator, stopVia]).size !== 3) throw Error('Choose a distinct publisher, operator and bridge.');
  return '\n-# Stop via <@' + stopVia + '>';
}

export function inboxStop(operator: string) {
  return '!stop-plan\n-# Requested by <@' + operator + '> via Forum plan';
}

type StopCommand = { actor:string; bot?:boolean; content:string; receipt?:string };

function direct(input: StopCommand, publisher: string, operator: string) {
  return input.content.trim() === '!stop-plan' && input.actor === (input.bot ? publisher : operator);
}

export function stopPlan(task: ForumTask, publisher: string, input: StopCommand) {
  if (!task.operator || task.stopped) return undefined;
  const { actor, bot, content, receipt } = input;
  const delegated = bot && actor === task.stopVia && content === inboxStop(task.operator);
  if (!delegated && !direct(input, publisher, task.operator)) return undefined;
  const author = delegated ? { by:task.operator, via:actor } : { by:actor };
  return receipt ? { ...task, stopped:{ id:receipt, ...author } } : task;
}
