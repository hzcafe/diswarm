import { MessageFlags } from 'discord.js';
import { deferPanel, type PanelInput } from './discord-board-interaction.js';
import { access, connect, current, deliveries, forumVersion, operated, replyOnce, type Reader } from './discord-forum-inbox.js';
import { card, command, controlModal, parseControl, menu, preview, type ManageControl, type OperatorDraft } from './discord-forum-manage.js';
import type { ForumAgent, RecordView } from './forum-agent.js';
import { downloadPatch } from './forum-evidence.js';
import { operatorParent, validNeeds } from './forum-graph.js';
import { labels, managementReceipt } from './forum-management.js';
import { compareIds, discordId } from './forum-task.js';

const unavailable = 'Check your access and refresh Forum tasks.';
type Context = {reader:Reader; agent:ForumAgent; draft:OperatorDraft};

function trusted({reader,draft}:Context,view:RecordView) {
  if (view.thread.owner_id!==draft.publisher || !operated(reader,view,draft.bot)) throw new Error(unavailable);
}

function validate(ctx:Context,view:RecordView) {
  trusted(ctx,view);
  const {thread,task} = view;
  const {draft} = ctx;
  if (thread.thread_metadata?.locked || thread.thread_metadata?.archived ||
      task.revision!==draft.revision || forumVersion(view)!==draft.version) throw new Error(unavailable);
}

async function dependencies(ctx:Context,view:RecordView,value:string) {
  const {reader,agent,draft} = ctx;
  const ids = value==='none' ? [] : value.split(',').map(v=>discordId(v.trim()));
  if (ids.length>20 || new Set(ids).size!==ids.length) throw new Error(unavailable);
  const read = agent.snapshot(reader.exclude);
  for (const post of ids) {
    if (compareIds(post,draft.post)>=0) throw new Error(unavailable);
    const ref = {post,memberVersion:draft.memberVersion};
    await access(reader,ref,post,'read');
    const [thread] = await agent.threads(true,post);
    if (thread?.owner_id!==draft.publisher) throw new Error(unavailable);
    const parent = await read(post,thread);
    trusted(ctx,parent);
    if (!operatorParent(view.task,parent.task)) throw new Error(unavailable);
    await access(reader,ref,parent.task.revision,'read');
  }
  if (!await validNeeds(draft.post,ids,read)) throw new Error(unavailable);
}

async function prepare(ctx:Context,view:RecordView,value:string) {
  validate(ctx,view);
  const {draft,reader} = ctx;
  if (draft.action==='needs') await dependencies(ctx,view,value);
  if (draft.action==='reviewer') {
    const {review} = view.task;
    if (!review || view.evidenceIssue) throw new Error(unavailable);
    await access(reader,draft,review.message);
    await downloadPatch(view,review.message,review.hash);
  }
  await access(reader,draft,draft.revision);
}

async function send(ctx:Context,view:RecordView) {
  const {agent,reader,draft} = ctx;
  const {content,action,revision,value=''} = draft;
  if (!content || !action) throw new Error(unavailable);
  trusted(ctx,view);
  const receipt = await replyOnce(agent,reader,view,{
    draft,content,expected:revision,
    prepare:async ()=>{
      await prepare(ctx,view,value);
      const text = await command(action,value,draft);
      if (managementReceipt(view.task,view.thread,text)!==content) throw new Error(unavailable);
    },
    validate:fresh=>validate(ctx,fresh)
  });
  return card(reader,draft,['**'+labels[action]+'** · [View receipt]('+receipt+') in <#'+draft.post+'>']);
}

async function panel(input:PanelInput,reader:Reader,draft:OperatorDraft,control:ManageControl) {
  await access(reader,draft,draft.revision);
  const agent = await connect(input,reader,draft.bot);
  const ctx = {agent,reader,draft};
  const view = await agent.snapshot(reader.exclude)(draft.post);
  if (control.action==='send') return send(ctx,view);
  validate(ctx,view);
  if (control.action==='open' && !draft.action) return menu(reader,draft,view);
  if (!['check','preview'].includes(control.action)) throw new Error(unavailable);
  const value = input.isModalSubmit() ? input.fields.getTextInputValue('value').trim() : '';
  await prepare(ctx,view,value);
  return preview(reader,draft,view,{input});
}

export async function interactOperator(input:PanelInput,reader:Reader,key:string) {
  const control = parseControl(input,key);
  let draft:OperatorDraft;
  try {
    if (!control) throw new Error();
    draft = reader.board.browser.load(reader.owner,reader.channel,control.token,unavailable,'forumOperator');
    current(reader,draft);
    if (reader.questionOwners?.[draft.publisher]!==reader.owner) throw new Error();
    if (control.action==='write') return await controlModal(input,reader,control.token,draft);
  } catch {
    await input.reply({content:unavailable,flags:MessageFlags.Ephemeral});
    return;
  }
  await deferPanel(input);
  const result = await deliveries.run(draft.post,()=>panel(input,reader,draft,control))
    .catch(()=>card(reader,draft,[unavailable]));
  await input.editReply(result);
}
