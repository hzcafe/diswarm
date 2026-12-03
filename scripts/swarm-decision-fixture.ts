import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { MessageFlags } from 'discord.js';
import { boardCli, type BoardService } from '../src/board-service.js';
import { interactDecisions } from '../src/discord-decisions.js';

/** Exercise the Discord command handler as the pilot bot. Discord member clicks are never synthesized on the network. */
export async function answerPilotDecision(board: BoardService, root: string, owner: string, forum: string,
  guild: string, post: string, task: string, source: number, message: string) {
  let path = join(root, 'fixture-agent.key');
  const worker = (...args: string[]) => boardCli(root, [...args, '--credential-file', path]).then(JSON.parse);
  const interact = async (kind: 'command' | 'select' | 'modal' | 'button', params: Record<string, unknown>) => {
    let response: any, modal: any;
    await interactDecisions({
      guildId: guild, channelId: post, id: randomUUID(), user: { id: owner }, isChatInputCommand: () => kind === 'command',
      isStringSelectMenu: () => kind === 'select', isModalSubmit: () => kind === 'modal', isButton: () => kind === 'button',
      deferReply: async (opts: { flags: number }) => { assert.equal(opts.flags, MessageFlags.Ephemeral); },
      deferUpdate: async () => { }, editReply: async (opts: any) => { response = opts; },
      showModal: async (value: any) => { modal = value.toJSON(); }, ...params
    } as unknown as Parameters<typeof interactDecisions>[0], board.decisions, forum);
    return { response, modal };
  };
  const { agent } = await worker('pair', owner, 'fixture-reader');
  const slash = (name: string) => interact('command', { options: { getSubcommand: () => name, getString: (key: string) => key === 'agent' ? agent : null } });
  assert.match((await slash('link-agent')).response.content, /Linked fixture/);
  const question = 'Private fixture question · ' + randomUUID();
  const labels = ['Scripted Board decision: use the recorded receipt line.', 'Keep the source message as evidence.'];
  const text = labels.join('\n');
  const item = await worker('propose', task, 'receipt-source', question, ...labels, '--multiple', '--evidence', String(source), '--reply-to', String(source));
  assert.equal(item.anchor, message);
  const oldPath = path;
  path = join(root, 'replacement-agent.key');
  const rotation = await worker('prepare-rotation', agent);
  const preview = (await interact('command', { options: { getSubcommand: () => 'rotate', getString: () => rotation.request } })).response;
  const activate = preview.components[0].toJSON().components[0];
  assert.equal(activate.label, 'Replace credential');
  const confirmation = (await interact('button', { customId: activate.custom_id })).response;
  assert(confirmation.content.includes(agent));
  await assert.rejects(boardCli(root, ['decision', task, 'receipt-source', '--credential-file', oldPath]), /unavailable/);
  assert.equal((await worker('decision', task, 'receipt-source')).id, item.id);
  const list = (await slash('inbox')).response;
  const picker = list.components[0].toJSON().components[0];
  assert(picker.options.some((option: { value: string; label: string }) => option.value === String(item.id) && option.label.includes(question)));
  const detail = (await interact('select', { customId: picker.custom_id, values: [String(item.id)] })).response;
  assert(detail.content.includes('/' + post + '/' + message));
  const choose = detail.components[0].toJSON().components[0];
  assert.equal(choose.max_values, 2);
  const { modal } = await interact('select', { customId: choose.custom_id, values: choose.options.map((o: { value: string }) => o.value) });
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
  return { item: item.id, entry: answers[0].seq as number, owner, anchor: message, text, question, selectedLabels: labels.length, rotatedAgent: agent };
}
