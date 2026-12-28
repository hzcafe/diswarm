import { boardProse } from './board-markdown.js';
import type { Task } from './board.js';

interface Mentions { direct: Set<string>; groups: Set<string> }

const namedUser = /(?<![\w@/\\.-])@\[vercel:user:discordex-([a-zA-Z0-9_-]+)\]/g;
const namedGroup = /(?<![\w@/\\.-])@(people|everyone)(?![\w-]|\.\w)/gi;
const mention =
  /(?<![\w@/\\.-])(?:<@!?(\d{1,20})>|@\[((?:discord:\d{1,20}|agent:[\da-f-]{36}|local:\d+\+[\w.-]{1,80}|agents-of:discord:\d{1,20}))\]|@(myagents|agents|humans|all)(?![\w-]|\.\w))/gi;

function namedChannelMentions(raw: string, into: Mentions) {
  for (const [, encoded = ''] of raw.matchAll(namedUser)) {
    const actor = Buffer.from(encoded, 'base64url').toString();
    if (/^(discord:\d{15,20}|agent:[a-f0-9-]{36})$/.test(actor) && Buffer.from(actor).toString('base64url') === encoded)
      {into.direct.add(actor);}
  }
  for (const [, group = ''] of raw.matchAll(namedGroup)) into.groups.add(group.toLowerCase() === 'people' ? 'humans' : 'all');
}

function addMention([, user, actor, group]: RegExpMatchArray, into: Mentions) {
  if (user) into.direct.add('discord:' + user);
  else if (actor?.toLowerCase().startsWith('agents-of:')) into.groups.add(actor.toLowerCase());
  else if (actor) into.direct.add(/^local:/i.test(actor) ? 'local:' + actor.slice(6) : actor.toLowerCase());
  else if (group) into.groups.add(group.toLowerCase());
}

export function activityMentions(text: string, namedChannel = false): Mentions {
  const found: Mentions = { direct: new Set<string>(), groups: new Set<string>() };
  if (!text.includes('@')) return found;
  boardProse(text, '@', (raw) => {
    if (namedChannel) namedChannelMentions(raw, found);
    for (const m of raw.matchAll(mention)) addMention(m, found);
  });
  return found;
}

/** Agent membership is the current assignment or an admitted holder. */
export function taskWorkers(task: Task, now: () => number): Set<string> {
  const holder = task.state === 'claimed' && task.until && task.until > now() ? [task.holder] : [];
  return new Set([task.assignee, ...holder].filter((v): v is string => Boolean(v?.startsWith('agent:'))));
}

export interface PostAudience extends Mentions {
  actor: string;
  followers: Set<string>;
  workers: Set<string>;
  ownsAgent: (owner: string, id: string) => boolean;
}

function groupOwners(groups: Set<string>, actor: string): string[] {
  const owners = Array.from(groups)
    .filter((g) => g.startsWith('agents-of:discord:'))
    .map((g) => g.slice('agents-of:discord:'.length));
  if (groups.has('myagents') && actor.startsWith('discord:')) owners.push(actor.slice(8));
  return owners;
}

function groupReaches(person: string, audience: PostAudience, owners: string[]): boolean {
  const { groups, workers, ownsAgent } = audience;
  if (/^(?:discord|local):/.test(person)) return groups.has('humans') || groups.has('all');
  if (!workers.has(person) || !person.startsWith('agent:') || !groups.size) return false;
  return groups.has('agents') || groups.has('all') || owners.some((owner) => ownsAgent(owner, person.slice(6)));
}

/** The people a post mentions directly or through a group, without its author. */
export function mentionedRecipients(audience: PostAudience): Set<string> {
  const { actor, direct, groups, followers, workers } = audience;
  for (const candidate of Array.from(direct))
    {if (candidate.startsWith('agent:') && !workers.has(candidate)) direct.delete(candidate);}
  const owners = groupOwners(groups, actor);
  for (const person of followers) if (groupReaches(person, audience, owners)) direct.add(person);
  direct.delete(actor);
  return direct;
}
