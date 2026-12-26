import { boardCommands, credentialCommands } from './board-cli-fixture.js';
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { join } from 'node:path';
import { MessageFlags, Routes, type REST, type APIEmbed, type APIMessage } from 'discord.js';
import type { BoardService } from '../src/board-service.js';
import { interactDecisions } from '../src/discord-decisions.js';
import { interactAgentChat } from '../src/discord-agent-chat.js';
import type { Store } from '../src/store.js';

type ChatInput = Parameters<typeof interactAgentChat>[0];
type ChatOption = { label: string; value: string; description?: string; default?: boolean };
type ChatControl = {
  type: number;
  custom_id: string;
  label?: string;
  placeholder?: string;
  style?: number;
  disabled?: boolean;
  url?: string;
  options?: ChatOption[];
};
type ChatField = { type: number; custom_id: string; label?: string; value?: string; placeholder?: string; required?: boolean; options?: ChatOption[] };
type ChatModal = {
  custom_id: string;
  title: string;
  components: Array<{ type: number; label?: string; description?: string; components?: ChatField[]; component?: ChatField }>;
};
type ChatFile = { name?: string | null; attachment: Buffer };
type ChatPayload = {
  content?: string | null;
  embeds?: APIEmbed[];
  files?: ChatFile[];
  flags?: number;
  components?: Array<{ toJSON: () => { components: ChatControl[] } }>;
};
export function chatDevice({ invoke, guild, forum, channel, owner, parent = forum }: {
  invoke: (input: ChatInput) => Promise<void>;
  guild: string;
  forum: string;
  channel: string;
  owner: string;
  parent?: string | null;
}) {
  return async (
    options: {
      button?: string;
      select?: string;
      submit?: string;
      agent?: string;
      values?: string[];
      command?: string;
      view?: string;
      body?: string;
      strings?: Record<string, string>;
      integers?: Record<string, number>;
      fields?: Record<string, string>;
      selectedFields?: Record<string, string[]>;
      upload?: {name:string;url:string;size:number;contentType:string|null};
      id?: string;
    } = {}
  ) => {
    let reply: ChatPayload | undefined; let modal: ChatModal | undefined; let flags: number | undefined;
    const input = {
      id: options.id ?? randomUUID(),
      channelId: channel,
      guildId: guild,
      channel: { id: channel, parentId: parent, isThread: () => parent !== null && channel !== forum },
      user: { id: owner },
      commandName: 'diswarm',
      isButton: () => Boolean(options.button),
      isChatInputCommand: () => !options.button && !options.select && !options.submit,
      isStringSelectMenu: () => Boolean(options.select),
      isModalSubmit: () => Boolean(options.submit),
      isFromMessage: () => true,
      customId: options.button ?? options.select ?? options.submit ?? '',
      values: options.values ?? [options.agent],
      options: {
        getSubcommandGroup: () => 'board',
        getAttachment: () => options.upload ?? null,
        getInteger: (key: string) => options.integers?.[key] ?? null,
        getUser: (key:string) => options.strings?.[key] ? {id:options.strings[key]} : null,
        getSubcommand: () => options.command ?? 'chat',
        getString: (key: string) =>
          options.strings?.[key] ??
          (key === 'view' ? options.view : key === 'agent' ? options.agent : undefined) ??
          null
      },
      fields: { fields: new Map(Object.entries(options.selectedFields ?? {})), getStringSelectValues:(key:string)=>options.selectedFields?.[key] ?? [], getUploadedFiles: () => ({first:()=>options.upload}), getTextInputValue: (key: string) => options.fields?.[key] ?? (options.selectedFields && key !== 'body' ? '' : options.body) ?? '' },
      deferred: false,
      deferReply: async (v: { flags?: number }) => {
        flags = v.flags;
        input.deferred = true;
      },
      deferUpdate: async () => {
        input.deferred = true;
      },
      reply: async (v: ChatPayload) => {
        reply = v;
        flags = v.flags;
      },
      editReply: async (v: ChatPayload) => {
        reply = v;
      },
      showModal: async (v: { toJSON: () => ChatModal }) => {
        modal = v.toJSON();
      }
    };
    await invoke(input as unknown as ChatInput);
    const controls = (reply?.components ?? []).flatMap((row) => row.toJSON().components);
    return {
      content: reply?.content ?? '',
      embeds: reply?.embeds ?? [],
      files: reply?.files ?? [],
      flags,
      modal,
      controls,
      control(label: string) {
        const b = controls.find((c) => c.label === label || c.placeholder === label);
        assert(b, 'Missing ' + label + ' on ' + reply?.content);
        return b.custom_id;
      }
    };
  };
}

export async function verifyForumChat({ board, store, dir, rest, guild, forum, channel, owner, task, agent }: {
  board: BoardService;
  store: Store;
  dir: string;
  rest: REST;
  guild: string;
  forum: string;
  channel: string;
  owner: string;
  task: string;
  agent: string;
}) {
  const mobile = chatDevice({ invoke: (input) => interactAgentChat(input, board), guild, forum, channel, owner });
  const key = join(dir, 'replacement-agent.key');
    const worker = credentialCommands(boardCommands(dir), key);
  const denied = await worker('chat-read').then(
    () => false,
    (e) => /unavailable/.test(e.message)
  );
  assert(denied);
  const picked = await mobile({ agent });
  assert.equal(picked.flags, MessageFlags.Ephemeral);
  const enabled = await mobile({ button: picked.control('Enable chat') });
  const human = 'Private owner note ' + randomUUID();
    const agentText = 'Private agent note ' + randomUUID();
    const id = randomUUID();
  const editor = await mobile({ button: enabled.control('Save a draft') });
  const saved = await mobile({ submit: editor.modal!.custom_id, body: human });
  assert.deepEqual((await worker('chat-read')).items, []);
  const compose = await mobile({ button: saved.control('Write a message') });
  assert.equal(compose.modal!.components[0]!.components![0]!.value, human);
  await mobile({ submit: compose.modal!.custom_id, body: human, id });
  await mobile({ submit: compose.modal!.custom_id, body: human, id });
  const heard = await worker('chat-wait', '0', '--wait-seconds', '20');
  assert.deepEqual(
    heard.items.map((m: { author: string; body: string }) => [m.author, m.body]),
    [['discord:' + owner, human]]
  );
  const sent = await worker('chat-send', agentText, '--request-id', 'chat-reply');
  assert.deepEqual(await worker('chat-send', agentText, '--request-id', 'chat-reply'), sent);
  const read = await mobile({ agent });
  assert.equal(read.embeds.length, 2);
  assert.equal(read.embeds[1]!.description, agentText);
  const seen = await mobile({ button: read.control('Mark page read') });
  assert(seen.content.includes('0 unread'));
  const question = 'Private receipt choice ' + randomUUID();
    const note = 'Private selection ' + randomUUID();
  const item = await worker(
    'propose',
    'chat',
    'private-receipt',
    question,
    'Keep private',
    'Later',
    '--reply-to',
    String(sent.position),
    '--evidence',
    String(heard.items[0].position)
  );
  assert.equal(item.destination, 'chat');
  const inbox = chatDevice({ invoke: (input) => interactDecisions(input, board.decisions, forum), guild, forum, channel, owner });
  const listing = await inbox({ command: 'inbox', view: 'open' });
  const pick = listing.controls.find((c: { options?: Array<{ value: string }> }) => c.options?.some((o) => o.value === String(item.id)));
  assert(pick, 'Private question missing from Inbox');
  const detail = await inbox({ select: pick.custom_id, values: [String(item.id)] });
  assert(detail.content.includes('Answer goes to your private chat'));
  assert(detail.content.includes(human));
  const choice = detail.controls.find((c: { placeholder?: string }) => c.placeholder === 'Choose an answer');
  const reply = await inbox({ select: choice!.custom_id, values: ['0'] });
  assert.equal(reply.modal!.title, 'Send answer to private agent chat');
  const submit = { submit: reply.modal!.custom_id, body: note, id: randomUUID() };
  const confirmed = await inbox(submit);
  assert(confirmed.content.includes('private agent chat'));
  assert.equal((await inbox(submit)).content, confirmed.content);
  const answered = await worker('decision', 'chat', 'private-receipt');
  assert.equal(answered.state, 'answered');
  const answerText = 'Keep private\n' + note;
  assert.equal(answered.answer.text, answerText);
  const history = await worker('chat-read', String(sent.position));
  assert.equal(history.items.length, 1);
  assert.deepEqual(
    [history.items[0].author, history.items[0].body, history.items[0].replyTo, history.items[0].position],
    ['discord:' + owner, answerText, sent.position, answered.answer.entry]
  );
  const privateBodies = [human, agentText, question, note];
  const closed = await mobile({ button: seen.control('Turn off agent access') });
  assert(closed.content.includes('Agent access is off'));
  await assert.rejects(worker('chat-read'), /unavailable/);
  const bytes = JSON.stringify(board.tasks.events(0, task));
  for (const text of privateBodies) {
    assert(!bytes.includes(text));
    assert.equal(
      store.db.query<{ n: number }, [string]>('SELECT count(*) AS n FROM outbox WHERE instr(payload,?)>0').get(text)!.n,
      0
    );
  }
  return {
    agent,
    owner,
    task,
    channel,
    humanPosition: heard.items[0].position,
    agentPosition: sent.position,
    privateDecision: item.id,
    answerPosition: answered.answer.entry,
    replyTo: history.items[0].replyTo,
    answerSha256: createHash('sha256').update(answerText).digest('hex'),
    ownerSha256: createHash('sha256').update(human).digest('hex'),
    agentSha256: createHash('sha256').update(agentText).digest('hex'),
    checkDiscord: () => verifyPrivateForumBodies(rest, channel, privateBodies)
  };
}

export async function verifyPrivateForumBodies(rest: REST, channel: string, privateBodies: string[]) {
  let before: string | undefined;
    let total = 0;
  for (;;) {
    const query = new URLSearchParams({ limit: '100', ...(before ? { before } : {}) });
    const rows = (await rest.get(Routes.channelMessages(channel), { query })) as APIMessage[];
    const page = JSON.stringify(rows);
    for (const body of privateBodies) assert(!page.includes(body));
    total += rows.length;
    if (rows.length < 100) break;
    before = rows.at(-1)!.id;
  }
  assert(total > 0);
  return total;
}
