import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { DiscordAdapter } from '../src/discord.js';
import type { Task } from '../src/board.js';
import { interactRun } from '../src/discord-runs.js';
import type { Config } from '../src/config.js';
import type { SwarmRuns } from '../src/swarm-runs.js';
import type { BoardService } from '../src/board-service.js';
import type { WorkerModel } from '../src/models.js';
import type { Store } from '../src/store.js';
import type { PilotForum } from './swarm-forum.js';

type Context = { adapter: DiscordAdapter; store: Store; forum: PilotForum; task: Task };
type Step =
  | { command: 'start'|'plan'|'review'|'area'; tokens?:number; model?:string; effort?:string; agent?: string; publish?: string; id?:string; path?:string; focus?:string }
  | { button: string }
  | { menu: string; position: string }
  | { modal: string; text: string };
type Component = {
  data: { custom_id?: string; placeholder?: string; label?: string };
  options?: Array<{ data: { value: string } }>;
};
type Panel = { content?: string; data?: { custom_id: string }; components?: Array<{ components: Component[] }>; files?: Array<{name:string; attachment:Buffer}> };

// Script the Discord member interaction only. The adapter, Board writer, card delivery and daemon reviewer stay live.
type Receive = (input: Parameters<typeof interactRun>[0]) => Promise<void>;
async function press(ctx: Context, step: Step, receive?: Receive): Promise<Panel> {
  let panel: Panel | undefined;
  const received = async (value: Panel) => {
    panel = value;
  };
  const input = {
    id: randomUUID(),
    commandName: 'diswarm',
    guildId: ctx.forum.guild,
    channelId: ctx.task.channel!,
    user: { id: ctx.forum.bot },
    channel: { isThread: () => true, parentId: ctx.forum.forum },
    isChatInputCommand: () => 'command' in step,
    isButton: () => 'button' in step,
    isStringSelectMenu: () => 'menu' in step,
    isModalSubmit: () => 'modal' in step,
    customId: 'button' in step ? step.button : 'menu' in step ? step.menu : 'modal' in step ? step.modal : undefined,
    values: 'menu' in step ? [step.position] : [],
    message: { flags: { has: () => false } },
    options: {
      getSubcommandGroup: () => 'run',
      getSubcommand: () => 'command' in step ? step.command : 'status',
      getInteger: (key:string) => 'command' in step && key==='budget-tokens' ? step.tokens??null : null,
      getString: (key: 'agent'|'publish'|'id'|'path'|'focus'|'model'|'effort') => ('command' in step ? step[key] ?? null : null)
    },
    fields: { getTextInputValue: () => ('modal' in step ? step.text : '') },
    deferred: false,
    deferReply: async () => {
      input.deferred = true;
    },
    showModal: received,
    editReply: received,
    reply: received
  };
  if (receive) await receive(input as unknown as Parameters<typeof interactRun>[0]);
  else await (ctx.adapter as unknown as { interact(input: unknown): Promise<void> }).interact(input);
  assert(panel, 'The run interaction returned no response.');
  return panel;
}
function runId(response: Panel) {
  const button = response.components?.flatMap((r) => r.components).find((b) => b.data.label === 'Refresh')
    ?.data.custom_id;
  assert(button && button.startsWith('dx:run:view:'), response.content ?? 'Start returned no run card.');
  return button.split(':')[3]!;
}
export async function startPilotPipeline(ctx: Context, { agent, automatic = false, publish, workerModel }: {
  agent?: string; automatic?: boolean; publish?: string; workerModel?: WorkerModel;
} = {}) {
  const panel=await press(ctx, { command: automatic ? 'plan' : 'start', agent, publish, ...workerModel });
  if(workerModel)assert(panel.content?.includes(workerModel.model) && panel.content.includes(workerModel.effort!));
  return runId(panel);
}
// Use the same live autocomplete route as a phone client. Only the Discord interaction is scripted.
export async function choosePilotModel(ctx:Context):Promise<WorkerModel>{
  const choices=async(name:string,value:string,model?:string)=>{
    let reply:Array<{name:string;value:string}>|undefined;
    const input={isAutocomplete:()=>true, commandName:'diswarm',guildId:ctx.forum.guild,channelId:ctx.task.channel!,user:{id:ctx.forum.bot},
      channel:{isThread:()=>true,parentId:ctx.forum.forum},options:{getSubcommandGroup:()=>'run',getSubcommand:()=>'plan',
        getFocused:()=>({name,value}),getString:()=>model??null},respond:async(items:typeof reply)=>{reply=items;}};
    await (ctx.adapter as unknown as {interact(input:unknown):Promise<void>}).interact(input);
    assert(reply?.length,'The pilot needs live Codex autocomplete choices.');
    return reply;
  };
  const models=await choices('model','sol');
  const model=(models.find(m=>m.value==='gpt-6.2-sol')??models[0]!).value;
  const efforts=await choices('effort','',model);
  return {model,effort:(efforts.find(e=>e.value==='xhigh')??efforts[0]!).value};
}
export async function startPilotBudget(ctx:Context,tokens:number){
  return runId(await press(ctx,{command:'start',tokens}));
}
export async function startPilotReview(ctx: Context) {
  return runId(await press(ctx,{command:'review'}));
}
export async function addPilotReviewArea(ctx:Context,id:string,path:string,focus:string){
  assert.equal(runId(await press(ctx,{command:'area',id,path,focus})),id);
}
export async function readPilotReview(ctx:Context,button:string) {
  const panel=await press(ctx,{button});
  assert(panel.files?.length,panel.content ?? 'Missing Review report.');
  return Buffer.concat(panel.files.map(f=>f.attachment));
}
export async function guidePilotReviewer(ctx: Context, run: string) {
  const post = ctx.task.channel!;
    const key = 'board-run:' + ctx.forum.forum + ':' + run;
  const card = ctx.store.messageId(key);
  assert(card, 'Missing published run card.');
  const published = await ctx.forum.read(post, card);
  const view = 'dx:run:view:' + run;
  assert(JSON.stringify(published.components).includes(view));
  const panel = await press(ctx, { button: view });
  const menu = panel.components
    ?.flatMap((r) => r.components)
    .find((c) => c.data.placeholder === 'Add guidance to a task');
  assert(
    menu && menu.data.custom_id && menu.options?.length === 1,
    panel.content ?? 'Unexpected run interaction response.'
  );
  const modal = await press(ctx, { menu: menu.data.custom_id, position: menu.options[0]!.data.value });
  assert(modal.data?.custom_id, modal.content ?? 'Unexpected run interaction response.');
  const marker = 'guidance-' + randomUUID().slice(0, 8);
  const text =
    'Scripted fixture guidance for the independent reviewer. Perform the requested patch checks. Include ' +
    marker +
    ' in your final summary along with the checked receipt digest.';
  const submitted = await press(ctx, { modal: modal.data.custom_id, text });
  const entry = Number(submitted.content?.match(/Guidance recorded at task entry (\d+)/)?.[1]);
  assert(Number.isSafeInteger(entry) && entry > 0, submitted.content ?? 'Unexpected run interaction response.');
  await ctx.adapter.deliverNativeCards();
  const delivered = ctx.store.db
    .query<
      { message: string },
      [string, number]
    >('SELECT message FROM board_managed_replies WHERE id=? AND entry=? AND delivered=1')
    .get(ctx.task.id, entry);
  assert(delivered?.message);
  const note = await ctx.forum.read(post, delivered.message);
  assert(JSON.stringify(note.components).includes(marker));
  return { run, post, card, entry, guidanceMessage: delivered.message, marker };
}

// The pilot's session transport creates local smoke-<thread> channels. Only the selected reviewer's binding is writable.
export async function steerPilotReviewer(
  ctx: Context,
  { run, runs, config, signal }: { run: string; runs: SwarmRuns; config: Config; signal: AbortSignal }
) {
  const selected = ctx.store.db.query<{ id: string; thread: string; turn: string }, string[]>(`
    SELECT w.id,w.thread,w.turn FROM board_workers w JOIN board_worker_reviews r ON r.reviewer=w.id
    JOIN board_run_workers l ON l.worker=w.id WHERE w.forum=? AND w.task=? AND l.run=? AND w.stage='sent' AND w.turn IS NOT NULL`);
  let worker = selected.get(ctx.forum.forum, ctx.task.id, run);
  while (!worker) {
    signal.throwIfAborted();
    const phase = ctx.store.db
      .query<{ phase: string }, string[]>('SELECT phase FROM board_runs WHERE id=?')
      .get(run)?.phase;
    assert.equal(phase, 'active', 'The review ended before a steer could be submitted');
    await Bun.sleep(40);
    worker = selected.get(ctx.forum.forum, ctx.task.id, run);
  }
  const { id, thread, turn } = worker;
  const receive: Receive = (input) =>
    interactRun(
      input,
      runs,
      config,
      async (member, session) =>
        member === ctx.forum.bot && session === 'smoke-' + thread && ctx.store.byChannel(session)?.threadId === thread
    );
  const panel = await press(ctx, { button: 'dx:run:view:' + run }, receive);
  const menu = panel.components
    ?.flatMap((r) => r.components)
    .find((c) => c.data.placeholder === 'Steer an active turn');
  assert(menu?.data.custom_id && menu.options?.length === 1, panel.content ?? 'Missing steer target.');
  const modal = await press(ctx, { menu: menu.data.custom_id, position: menu.options[0]!.data.value }, receive);
  assert(modal.data?.custom_id, modal.content ?? 'Missing steering form.');
  const marker = 'private-steer-' + randomUUID();
  const text =
    'Continue the independent review of the patch and its bytes. This private correlation marker belongs only in the worker session: ' +
    marker +
    '.';
  const submit = { modal: modal.data.custom_id, text };
  const receipt = await press(ctx, submit, receive);
  assert.match(receipt.content ?? '', /Codex accepted/);
  assert.equal((await press(ctx, submit, receive)).content, receipt.content);
  const row = ctx.store.db
    .query<
      { id: string; worker: string; thread: string; turn: string; digest: string; outcome: string },
      string[]
    >('SELECT id,worker,thread,turn,digest,outcome FROM board_run_steers WHERE forum=? AND run=?')
    .all(ctx.forum.forum, run);
  assert.equal(row.length, 1);
  assert.deepEqual(row[0], {
    id: 'run-steer-' + modal.data.custom_id.split(':').at(-1),
    worker: id,
    thread,
    turn,
    digest: Bun.SHA256.hash(text, 'hex'),
    outcome: 'Accepted'
  });
  return { ...row[0], run, marker, sessionTransport: 'scripted local worker session' };
}
export async function readPilotSteer(
  ctx: Context,
  board: BoardService,
  steer: Awaited<ReturnType<typeof steerPilotReviewer>>,
  signal: AbortSignal
) {
  const audit = 'Run ' + steer.run + ' · Reviewer ' + steer.worker + ' · Steer active turn · Accepted';
  for (;;) {
    signal.throwIfAborted();
    const history = await board.history(0, ctx.task.id);
    const entries = history.filter((e) => e.text === audit && e.actor === 'discord:' + ctx.forum.bot);
    assert(!history.some((e) => e.text?.includes(steer.marker)), 'Private steering text appeared in task history.');
    assert(entries.length <= 1, 'Duplicate public receipt.');
    if (entries[0]) {
      await ctx.adapter.deliverNativeCards();
      const copy = ctx.store.db
        .query<
          { message: string },
          [string, number]
        >('SELECT message FROM board_managed_replies WHERE id=? AND entry=? AND delivered=1')
        .get(ctx.task.id, entries[0].seq);
      if (copy?.message) {
        const post = await ctx.forum.read(ctx.task.channel!, copy.message);
        const rendered = JSON.stringify(post.components);
        assert(rendered.includes(audit) && !rendered.includes(steer.marker), 'Wrong receipt on Discord.');
        return { message: copy.message, entry: entries[0].seq };
      }
    }
    await Bun.sleep(100);
  }
}
