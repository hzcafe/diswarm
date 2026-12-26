import { ButtonStyle, MessageFlags, Routes, TextInputStyle, codeBlock, type InteractionEditReplyOptions } from 'discord.js';
import { buttonRows, discordButton, displayText, textInput, textModal } from './components.js';
import { sha256Json } from './digest.js';
import type { PanelInput } from './discord-board-interaction.js';
import { access, canPublish, current, deliveries, forumVersion, link, type Reader } from './discord-forum-inbox.js';
import type { Plan } from './discord-forum-stop.js';
import type { RecordView } from './forum-agent.js';
import { guidanceBody, guidanceLimit } from './forum-guidance.js';

export type GuideDraft = {
  kind:'forumGuide'; post:string; version:string; memberVersion:number; bot:string; publisher:string;
  number:number; plan:string; release:string; after:string; text?:string;
};
type Context = { reader:Reader; memberVersion:number; agent:{ me:string } };
type Target = { view:RecordView; number:number };
const unavailable = 'Guidance unavailable. Refresh the plan and check the task.';

export function guideControl(input:PanelInput, key:string) {
  const match = /^guide:(write|check|send):([a-f0-9-]{36})$/.exec(key);
  if (!match?.[1] || !match[2]) return undefined;
  const valid = match[1] === 'check' ? input.isModalSubmit() && input.isFromMessage() : input.isButton();
  if (!valid || input.isChatInputCommand() || !input.message?.flags.has(MessageFlags.Ephemeral)) return null;
  return { action:match[1], token:match[2] };
}
export type GuideControl = NonNullable<ReturnType<typeof guideControl>>;

function eligible({ reader,agent }:Context, plan:Plan) {
  return plan.gate.task.guidance && plan.operator === reader.owner && plan.gate.task.stopVia === agent.me &&
    canPublish(reader,plan.publisher);
}

function writable(view:RecordView) {
  return !!view.guidance && !view.thread.thread_metadata?.archived && !view.thread.thread_metadata?.locked &&
    !['done','cancelled'].includes(view.task.state);
}

function version(view:RecordView, plan:Plan) {
  return sha256Json([forumVersion(view),forumVersion(plan.gate)]);
}

function save(reader:Reader, draft:GuideDraft) {
  return reader.board.browser.save(reader.owner,reader.channel,draft);
}

export function guideButtons(ctx:Context, plan:Plan, targets:Target[]) {
  if (!eligible(ctx,plan) || plan.stopped) return [];
  const { reader, memberVersion, agent } = ctx;
  return targets.flatMap(({ view,number }) => {
    if (!writable(view)) return [];
    const post = view.thread.id;
    const token = save(reader,{ kind:'forumGuide', post, number, memberVersion, version:version(view,plan), bot:agent.me,
      plan:plan.post, release:plan.release, publisher:plan.publisher, after:view.guidance?.at(-1)?.id ?? post });
    return [discordButton(reader.prefix + 'guide:write:' + token,'Guide ' + number)];
  });
}

function load(reader:Reader, token:string) {
  const draft = reader.board.browser.load(reader.owner,reader.channel,token,unavailable,'forumGuide');
  current(reader,draft);
  if (!canPublish(reader,draft.publisher)) throw new Error(unavailable);
  return draft;
}

export async function composeGuide(input:PanelInput, reader:Reader, token:string) {
  if (!input.isButton()) throw new Error();
  try {
    const draft = load(reader,token);
    await access(reader,draft,draft.post);
    const note = textInput('guidance','Public instructions for the next pickup',guidanceLimit,TextInputStyle.Paragraph);
    if (draft.text) note.setValue(draft.text);
    await input.showModal(textModal(reader.prefix+'guide:check:'+token,'Guide task '+draft.number,note));
  } catch {
    await input.reply({ content:unavailable, flags:MessageFlags.Ephemeral });
  }
}

function response(content:string, reader:Reader, buttons:Array<ReturnType<typeof discordButton>> = []):InteractionEditReplyOptions {
  const back = discordButton(reader.prefix+'plan:'+reader.channel+':0:0','Back to plan');
  return { content, components:buttonRows([...buttons,back]), embeds:[], flags:MessageFlags.SuppressEmbeds, allowedMentions:{ parse:[] } };
}

function preview(reader:Reader, draft:GuideDraft, input:PanelInput, view:RecordView) {
  if (!input.isModalSubmit()) throw new Error();
  const text = input.fields.getTextInputValue('guidance').trim();
  if (!text || text.length > guidanceLimit || text.includes('\u0000')) throw new Error();
  const token = save(reader,{ ...draft, text });
  const title = displayText(view.thread.name,80).toWellFormed();
  const publicNote = '<@' + draft.bot + '> will post this publicly in <#' + draft.post + '> for <@' + reader.owner + '>.';
  const details = 'The next claim reads the latest five notes. Current work and its review stay unchanged.';
  const content = ['**Guide '+draft.number+' · '+title+'**',codeBlock(text),publicNote,details].join('\n');
  if (content.length > 2000) throw new Error();
  return response(content,reader,[
    discordButton(reader.prefix+'guide:send:'+token,'Post guidance',ButtonStyle.Primary),
    discordButton(reader.prefix+'guide:write:'+token,'Edit')
  ]);
}

function selected(ctx:Context, plan:Plan, draft:GuideDraft) {
  if (ctx.agent.me !== draft.bot || !eligible(ctx,plan) || plan.post !== draft.plan ||
      plan.release !== draft.release || plan.publisher !== draft.publisher) throw new Error();
  const view = plan.views[draft.number-1];
  if (view?.thread.id !== draft.post || !view.guidance) throw new Error();
  return { view, notes:view.guidance };
}

async function target(ctx:Context, plan:Plan, draft:GuideDraft) {
  const { view,notes } = selected(ctx,plan,draft);
  await access(ctx.reader,draft,draft.post);
  const index = draft.after === draft.post ? 0 : notes.findIndex(note => note.id === draft.after)+1;
  if (draft.after !== draft.post && !index) throw new Error();
  const saved = notes[index];
  if (saved && draft.text && saved.text === draft.text) return { view,receipt:saved.id };
  if (!writable(view) || plan.stopped || version(view,plan) !== draft.version) throw new Error();
  return { view };
}

async function sendGuidance(input:PanelInput, reader:Reader, draft:GuideDraft) {
  if (!draft.text) throw new Error();
  const content = guidanceBody({ member:reader.owner, bot:draft.bot, release:draft.release },draft.after,draft.text);
  const nonce = sha256Json(['guide',draft.post,draft.release,draft.after]).slice(0,24);
  await input.client.rest.post(Routes.channelMessages(draft.post),{ body:{
    content, nonce, flags:MessageFlags.SuppressEmbeds, enforce_nonce:true, allowed_mentions:{ parse:[], replied_user:false },
    message_reference:{ message_id:draft.post, channel_id:draft.post, fail_if_not_exists:true }
  } });
}

type Request = { input:PanelInput; control:GuideControl; reload:()=>Promise<Plan> };

export async function guidancePanel(ctx:Context, plan:Plan, { input,control,reload }:Request) {
  const { reader } = ctx;
  const draft = load(reader,control.token);
  const { view } = await target(ctx,plan,draft);
  if (control.action === 'check') return preview(reader,draft,input,view);
  if (control.action !== 'send' || !draft.text) throw new Error();
  return deliveries.run(draft.post,async () => {
    let { receipt } = await target(ctx,await reload(),draft);
    if (!receipt) {
      await sendGuidance(input,reader,draft).catch(() => {});
      receipt = (await target(ctx,await reload(),draft)).receipt;
    }
    if (!receipt) throw new Error();
    await access(reader,draft,receipt);
    return response('[Guidance recorded]('+link(reader,draft,receipt)+') for the next claim in <#'+draft.post+'>.',reader);
  });
}
