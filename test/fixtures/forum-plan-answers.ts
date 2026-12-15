import assert from 'node:assert/strict';
import { alice, type discord, guild, inboxBot, owner, publisher } from './forum.js';
import { phone } from './forum-phone.js';

export const settings = { bot:inboxBot, allowAnswers:true, forumQuestionOwners:{ [publisher]:owner }, forumPlanPublishers:[publisher] };

export function invite({post,receipt}:{post:string; receipt:string}) {
  return ['https://discord.com/channels/'+guild+'/'+post+'/'+receipt,'--from',owner,'--via',inboxBot,'--publisher',publisher];
}

export async function preview(d:ReturnType<typeof discord>, task:string, choice='First frame') {
  await d.run(alice,'claim',task);
  const example = d.send(task,owner,'Sample for review');
  const question = await d.run(alice,'block',task,'Which GIF preview?',
    '--option','First frame','--option','Full GIF','--source',example.id);
  await using ui = phone(d,settings);
  const detail = await ui.interact((await ui.interact()).press('Answer 1'));
  const card = await ui.interact(...detail.select(choice));
  const posted = await ui.interact(card.press('Post answer'));
  assert(posted.content.includes('Answer posted'),posted.content);
  const reply = d.posts.get(task)!.messages.at(-1)!;
  assert.equal(reply.message_reference?.message_id,question.revision);
  assert.equal(reply.author.id,inboxBot);
  assert.equal(reply.content,'!clarify <@'+owner+'> via Inbox\n'+choice);
  return {example,question:question.revision,answer:reply.id};
}
