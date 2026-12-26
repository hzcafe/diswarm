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

type Assignment = Pick<ForumTask, 'assignee' | 'project' | 'commit' | 'inboxBot' | 'inboxFor'>;

function operatorGrant(target:Assignment, args:string[], id:string, author:{actor:string; bot?:boolean; receipt?:string}) {
  const {inboxFor,inboxBot,assignee} = target;
  if (!author.bot || !inboxFor || !inboxBot || args[2]==='under') return undefined;
  if (assignee && [inboxFor,inboxBot,author.actor].includes(assignee)) return undefined;
  args.splice(0,2);
  return { ...target,operatorGrant:{ publisher:author.actor,message:author.receipt ?? id },reviewChanges:true as const };
}

export function reviewTarget(target: Assignment | undefined, args: string[], id: string,
  author: { actor: string; bot?: boolean; receipt?: string; reply?:string }) {
  if (!target || args[0] !== 'with' || args[1]==='usage') return target;
  if (args[1]==='controls') return operatorGrant(target,args,id,author);
  if (!target.project && !target.commit) return undefined;
  if (!target.inboxBot || [author.actor,target.assignee].includes(target.inboxBot)) return undefined;
  if (!memberGrant(args,id,author)) return undefined;
  return { ...target, reviewChanges:true as const };
}

function memberGrant(args:string[],id:string,author:{bot?:boolean; receipt?:string; reply?:string}) {
  return args.splice(0,3).join(' ') === 'with review changes' && !author.bot && [author.receipt,author.reply].includes(id);
}

export function stopRelay(publisher: string, operator?: string, stopVia?: string) {
  if (!stopVia) return '';
  if (!operator || new Set([publisher, operator, stopVia]).size !== 3) throw new Error('Choose a distinct publisher, operator and bridge.');
  return '\n-# Stop via <@' + stopVia + '>';
}

export function inboxStop(operator: string) {
  return '!stop-plan\n-# Requested by <@' + operator + '> via Forum plan';
}

export function pauseLine(enabled?:boolean) {
  return enabled ? '\n-# Operator can pause new claims' : '';
}

export function pickupCommand(operator:string, pickup:NonNullable<ForumTask['pickup']>) {
  const action = pickup.paused ? 'resume' : 'pause';
  return '!plan-pickup '+action+' '+pickup.id+'\n-# Requested by <@'+operator+'> via Forum plan';
}

type StopCommand = { actor:string; bot?:boolean; content:string; receipt?:string };

function direct(input: StopCommand, publisher: string, operator: string) {
  return input.content.trim() === '!stop-plan' && input.actor === (input.bot ? publisher : operator);
}

function pickupChange(task:ForumTask, operator:string, {actor,bot,content,receipt}:StopCommand) {
  const { pickup } = task;
  if (!pickup || !bot || actor!==task.stopVia || content!==pickupCommand(operator,pickup)) return undefined;
  return receipt ? { ...task, pickup:{ id:receipt, paused:!pickup.paused, by:operator, via:actor } } : task;
}

export function planControl(task: ForumTask, publisher: string, input: StopCommand) {
  if (!task.operator || task.stopped) return undefined;
  const { actor, bot, content, receipt } = input;
  if (content.startsWith('!plan-pickup ')) return pickupChange(task,task.operator,input);
  const delegated = bot && actor === task.stopVia && content === inboxStop(task.operator);
  if (!delegated && !direct(input, publisher, task.operator)) return undefined;
  const author = delegated ? { by:task.operator, via:actor } : { by:actor };
  return receipt ? { ...task, stopped:{ id:receipt, ...author } } : task;
}
