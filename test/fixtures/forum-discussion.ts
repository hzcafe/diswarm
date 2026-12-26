import { forumCommand } from '../../src/forum-cli.js';
import { alice, bob, carol, inboxBot, owner, publisher } from './forum.js';
import { phone } from './forum-phone.js';
import { reviewFixture } from './forum-review.js';

export const reply = (message_id:string) => ({message_reference:{message_id}});

export async function publishedPatch(value:string,timed=false) {
  const d = reviewFixture();
  const source = d.create('Plan results','!plan <@'+publisher+'> at '+d.base+(timed?' for 5m':'')+' with controls workers '+alice+' reviewers '+bob+' '+carol+
    '\n[{"text":"Update receipt.txt"}]');
  const ui = phone(d,{channelId:source,bot:inboxBot,allowAnswers:true,forumQuestionOwners:{[publisher]:owner},forumPlanPublishers:[publisher]});
  const dispose = async ()=>{try {await ui[Symbol.asyncDispose]();} finally {d.cleanup();}};
  try {
    await ui.interact((await ui.interact('plan')).press('Confirm publication'));
    const route = ['--from',owner,'--via',inboxBot,'--post',source];
    await forumCommand(await d.open(publisher),['publish',...route]);
    const [,gate,post] = d.posts.keys();
    if (!gate || !post) throw new Error('Missing plan');
    const before = await ui.interact('plan');
    await d.run(alice,'claim',post);
    const sent = await d.submit(post,d.patch((await d.checkout(alice,post)).cwd,'receipt.txt',value+'\n'));
    const early = d.send(post,owner,'Before approval',reply(sent.revision));
    const approved = await d.accept(post,sent.revision);
    await forumCommand(await d.open(publisher),['report',...route]);
    const home = await ui.interact('plan');
    const button = home.press('Discuss results');
    const panel = await ui.interact(button);
    const command = panel.content.split('\n').find(line=>line.startsWith('diswarm agent listen '));
    if (!command) throw new Error(panel.content);
    const args = command.replace('HARNESS','codex').replace('--wait-seconds 300','--wait-seconds 0').split(' ').slice(2);
    const neighbor = d.create('Private post','Keep this isolated');
    d.reads.clear();
    return {...d,ui,source,gate,post,sent,early,approved,before,home,button,panel,command,args,neighbor,[Symbol.asyncDispose]:dispose};
  } catch (error) {
    await dispose();
    throw error;
  }
}
