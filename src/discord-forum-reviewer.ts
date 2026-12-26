import { ButtonStyle, MessageFlags } from 'discord.js';
import { buttonRows, discordButton, textInput, textModal } from './components.js';
import { deferPanel, type PanelInput } from './discord-board-interaction.js';
import { access, connect, current, deliveries, forumVersion, link, replyOnce, type ForumTarget, type Reader } from './discord-forum-inbox.js';
import type { RecordView } from './forum-agent.js';
import { downloadPatch } from './forum-evidence.js';
import { directReview, managementReceipt } from './forum-management.js';

export type ForumReviewer = ForumTarget & { kind:'forumReviewer'; revision:string; content?:string };
const unavailable = 'Reviewer change unavailable. Check the post and refresh Forum tasks.';

export function reviewerVersion(view:RecordView, bot:string) {
  const { thread, task } = view;
  if (thread.thread_metadata?.archived || thread.thread_metadata?.locked || view.evidenceIssue) return undefined;
  return task.inboxBot===bot && directReview(task) ? forumVersion(view) : undefined;
}

function validate(view:RecordView, reader:Reader, draft:ForumReviewer) {
  const { thread, task } = view;
  if (thread.owner_id!==reader.owner || task.revision!==draft.revision || !task.review) throw new Error(unavailable);
  if (reviewerVersion(view,draft.bot)!==draft.version) throw new Error(unavailable);
  return task.review;
}

async function verifyPatch(view:RecordView, reader:Reader, draft:ForumReviewer) {
  const review = validate(view,reader,draft);
  await access(reader,draft,review.message);
  await downloadPatch(view,review.message,review.hash);
  await access(reader,draft,draft.revision);
  return review;
}

function back(reader:Reader, draft:ForumReviewer) {
  return discordButton(reader.prefix+'tasks:'+draft.page,'Forum tasks');
}

async function preview(view:RecordView, reader:Reader, draft:ForumReviewer, id:string) {
  const content = managementReceipt(view.task,view.thread,'!reviewer <@'+id+'>');
  if (!content) {
    validate(view,reader,draft);
    const edit = reader.board.browser.save(reader.owner,reader.channel,draft);
    return {
      content:'Enter a different reviewer’s bot ID. The owner, bridge and assigned workers cannot take this review.',
      components:buttonRows([discordButton(reader.prefix+'fSwitch:'+edit,'Edit'),back(reader,draft)])
    };
  }
  const review = await verifyPatch(view,reader,draft);
  const token = reader.board.browser.save(reader.owner,reader.channel,{...draft,content});
  const lines = [
    '**Change reviewer in <#'+draft.post+'>?**',
    '<@'+review.reviewer+'> → <@'+id+'> for [this patch]('+link(reader,draft,review.message)+').',
    'SHA-256 `'+review.hash+'`',
    '<@'+draft.bot+'> will post the change publicly for <@'+reader.owner+'>.'
  ];
  if (view.task.questionId) lines.push('The question stays open. Answer it in Forum questions to resume review.');
  const confirm = discordButton(reader.prefix+'fApply:'+token,'Confirm change',ButtonStyle.Primary);
  return {content:lines.join('\n'),components:buttonRows([confirm,back(reader,draft)])};
}

async function respond(input:PanelInput, reader:Reader, draft:ForumReviewer) {
  await access(reader,draft,draft.revision);
  const agent = await connect(input,reader,draft.bot);
  const view = await agent.snapshot(reader.exclude)(draft.post);
  if (input.isModalSubmit()) return preview(view,reader,draft,input.fields.getTextInputValue('value').trim());
  if (!draft.content) throw new Error(unavailable);
  const receipt = await replyOnce(agent,reader,view,{
    draft, expected:draft.revision, content:draft.content,
    prepare:()=>verifyPatch(view,reader,draft), validate:fresh=>validate(fresh,reader,draft)
  });
  return {content:'[Reviewer changed]('+receipt+') in <#'+draft.post+'>.',components:buttonRows([back(reader,draft)])};
}

function validControl(input:PanelInput, action?:string) {
  const valid = action==='fCheck' ? input.isModalSubmit() && input.isFromMessage() : input.isButton();
  return valid && !input.isChatInputCommand() && input.message?.flags.has(MessageFlags.Ephemeral);
}

export async function interactReviewer(input:PanelInput, reader:Reader, match:RegExpExecArray) {
  let draft:ForumReviewer;
  try {
    const [,action,token] = match;
    if (!token || !validControl(input,action)) throw new Error(unavailable);
    draft = reader.board.browser.load(reader.owner,reader.channel,token,unavailable,'forumReviewer');
    if (!!draft.content !== (action==='fApply')) throw new Error(unavailable);
    current(reader,draft);
    if (action==='fSwitch' && input.isButton()) {
      await access(reader,draft,draft.revision);
      await input.showModal(textModal(reader.prefix+'fCheck:'+token,'Change reviewer',textInput('value','Independent reviewer bot ID',20)));
      return;
    }
  } catch {
    await input.reply({content:unavailable,flags:MessageFlags.Ephemeral});
    return;
  }
  await deferPanel(input);
  const response = await deliveries.run(draft.post,()=>respond(input,reader,draft))
    .catch(()=>({content:unavailable,components:buttonRows([back(reader,draft)])}));
  await input.editReply({embeds:[],...response,flags:MessageFlags.SuppressEmbeds,allowedMentions:{parse:[]}});
}
