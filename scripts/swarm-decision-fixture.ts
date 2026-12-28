import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { MessageFlags } from 'discord.js';
import { boardCli, type BoardService } from '../src/board-service.js';
import { interactDecisions } from '../src/discord-decisions.js';

import { interactAgentChat } from '../src/discord-agent-chat.js';
import { chatDevice } from './swarm-chat-fixture.js';

interface DecisionControl {
  label?: string;
  custom_id: string;
  max_values?: number;
  options: Array<{ value: string; label: string }>;
}
interface DecisionReply {
  content: string;
  embeds: Array<{ description: string }>;
  components: Array<{ toJSON(): { components: DecisionControl[] } }>;
}
const buttonId = (panel: DecisionReply, label: string) => panel.components
  .flatMap((row) => row.toJSON().components).find((c) => c.label === label)?.custom_id;

/** Exercise the Discord command handler as the pilot bot. A member's click is a local call into the handler, with no network request as that member. */
export async function answerPilotDecision({ board, root, owner, forum, guild, post, task, source, message, rich = false }: {
  board: BoardService;
  root: string;
  owner: string;
  forum: string;
  guild: string;
  post: string;
  task: string;
  source: number;
  message: string;
  rich?: boolean;
}) {
  let path = join(root, 'fixture-agent.key');
  const worker = (...args: string[]) => boardCli(root, [...args, '--credential-file', path]).then(JSON.parse);
  const interact = async (kind: 'command' | 'select' | 'modal' | 'button', params: Record<string, unknown>) => {
    let response: DecisionReply | undefined;
    let modal: { custom_id: string } | undefined;
    await interactDecisions({
      guildId: guild, channelId: post, id: randomUUID(), user: { id: owner }, isChatInputCommand: () => kind === 'command',
      isStringSelectMenu: () => kind === 'select', isModalSubmit: () => kind === 'modal', isButton: () => kind === 'button',
      deferReply: async (opts: { flags: number }) => { assert.equal(opts.flags, MessageFlags.Ephemeral); },
      deferUpdate: async () => { }, editReply: async (opts: DecisionReply) => { response = opts; },
      showModal: async (value: { toJSON(): { custom_id: string } }) => { modal = value.toJSON(); }, ...params
    } as unknown as Parameters<typeof interactDecisions>[0], board.decisions, forum);
    return { response: response!, modal: modal! };
  };
  const { agent } = await worker('pair', owner, 'fixture-reader');
  const slash = (name: string) => interact('command', { options: { getSubcommand: () => name, getString: (key: string) => key === 'agent' ? agent : null } });
  assert.match((await slash('link-agent')).response.content, /Linked fixture/);
  const question = 'Private fixture question · ' + randomUUID();
  const labels = ['Scripted Board decision: use the recorded receipt line.', 'Keep the source message as evidence.'];
  const text = labels.join('\n');
  const privateMarkers = [question];
  const evidenceArgs: string[] = [];
  if (rich) {
    const mobile = chatDevice({ invoke: input => interactAgentChat(input, board), guild, forum, channel: post, owner });
    const chat = await mobile({ agent });
    await mobile({ button: chat.control('Enable chat') });
    const quote = 'Private sketch ' + randomUUID();
    const { position } = await worker('chat-send', quote, '--request-id', 'private-source');
    const comment = 'Compare both sources ' + randomUUID();
    privateMarkers.push(comment, quote);
    const file = join(root, 'decision-details.json');
    await writeFile(file, JSON.stringify({
      description: 'Reference material '.repeat(170),
      blocks: [
        { type: 'text', text: comment },
        { type: 'quote', source },
        { type: 'quote', source: { task: 'chat', seq: position } },
        { type: 'text', text: 'End of sources' }
      ]
    }), { mode: 0o600 });
    evidenceArgs.push('--file', file);
  }
  const item = await worker('propose', task, 'receipt-source', question, ...labels, '--multiple', '--evidence', String(source), '--reply-to', String(source), ...evidenceArgs);
  assert.equal(item.anchor, message);
  const oldPath = path;
  path = join(root, 'replacement-agent.key');
  const rotation = await worker('prepare-rotation', agent);
  const preview = (await interact('command', { options: { getSubcommand: () => 'rotate', getString: () => rotation.request } })).response;
  const activate = preview.components[0]!.toJSON().components[0]!;
  assert.equal(activate.label, 'Replace credential');
  const confirmation = (await interact('button', { customId: activate.custom_id })).response;
  assert(confirmation.content.includes(agent));
  await assert.rejects(boardCli(root, ['decision', task, 'receipt-source', '--credential-file', oldPath]), /unavailable/);
  assert.equal((await worker('decision', task, 'receipt-source')).id, item.id);
  const list = (await slash('inbox')).response;
  const picker = list.components[0]!.toJSON().components[0]!;
  assert(picker.options.some((option: { value: string; label: string }) => option.value === String(item.id) && option.label.includes(question)));
  let detail = (await interact('select', { customId: picker.custom_id, values: [String(item.id)] })).response;
  assert(detail.content.includes('/' + post + '/' + message));
  let evidencePages = 0;
  if (rich) {
    const click = async (id: string) => (await interact('button', { customId: id })).response;
    let page = await click(buttonId(detail, 'Read evidence')!);
    const pages: string[] = [];
    for (;;) {
      pages.push(page.embeds[0]!.description);
      assert(pages.length <= 20, 'Evidence navigation repeated a page');
      const next = buttonId(page, 'Next evidence');
      if (!next) break;
      page = await click(next);
    }
    assert.equal(item.sources.length, 2);
    const rendered = pages.join(' ');
    let previous = -1;
    for (const marker of [privateMarkers[1], '/' + post + '/' + message, privateMarkers[2], 'End of sources']) {
      const position = rendered.indexOf(marker!);
      assert(position > previous, 'Evidence missing or out of order');
      previous = position;
    }
    assert(pages.length >= 2);
    evidencePages = pages.length;
    detail = await click(buttonId(page, 'Question')!);
  }
  const choose = detail.components[0]!.toJSON().components[0]!;
  assert.equal(choose.max_values, 2);
  const { modal } = await interact('select', { customId: choose.custom_id, values: choose.options.map((o) => o.value) });
  const submit = { customId: modal.custom_id, fields: { getTextInputValue: () => '' } };
  const [first, second] = await Promise.all([interact('modal', submit), interact('modal', submit)]);
  assert.equal(first.response.content, second.response.content);
  const completed = await worker('decision', task, 'receipt-source');
  assert.equal(completed.state, 'answered');
  const entries = JSON.parse(await boardCli(root, ['history', task, '--profile', 'fixture-second-reader']));
  const answers = entries.filter((e: { text?: string }) => e.text === text);
  assert.equal(answers.length, 1); assert(!JSON.stringify(entries).includes(question));
  assert.equal(answers[0].actor, 'discord:' + owner); assert.equal(answers[0].replyTo, message);
  assert.equal(answers[0].seq, completed.answer.entry);
  return { item: item.id, entry: answers[0].seq as number, owner, anchor: message, text, question, selectedLabels: labels.length, rotatedAgent: agent, evidencePages, privateMarkers, sourceTasks: item.sources.map((s: {task:string}) => s.task) };
}
