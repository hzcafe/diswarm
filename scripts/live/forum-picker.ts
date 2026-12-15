import assert from 'node:assert/strict';
import { randomBytes, randomInt } from 'node:crypto';
import { MessageFlags } from 'discord.js';
import { storedApproval } from '../../src/types.js';
import { owner, other as post } from '../../test/fixtures/forum.js';
import { buttonId, member, press, privateMode } from '../../test/fixtures/forum-session.js';
import { until, withSession, type Session } from './forum-bridge.js';

async function rejection(click: ReturnType<typeof press>) {
  const denied = await until(() => click.messages[0], 'private rejection');
  assert(denied.flags && (denied.flags & MessageFlags.Ephemeral));
}

async function picker({ harness, adapter, store, chat, thread }: Session) {
  const codex = harness === 'codex';
  if (codex) {
    const mode = await privateMode(adapter, owner, 'plan');
    assert.match(mode.body, /Plan \(read and plan only\)/);
  }
  const options = ['Aqua','Pearl','Gold'].map(label => label + '-' + randomBytes(3).toString('hex'));
  const tool = codex ? 'request_user_input_async' : 'AskUserQuestion';
  const input = chat.say('Ask me which release color I want using ' + tool + ' once with one single-choice question. ' +
    'Use these exact three option labels, one per line below. After I select, reply with just the chosen label. ' +
    'No other tools, files, or changes.\n' + options.join('\n'));
  const label = codex ? 'Reply to Codex' : 'Choose';
  const [message, card] = await until(() => [...chat.cards].find(([, body]) => body.includes(label)), 'a delivered question');
  assert.equal(store.input(input)?.state, 'delivered');
  const choose = buttonId(card, label);
  const actor = owner;
  const open = press(adapter, choose, { actor, message });
  await until(() => open.modal, 'question picker');
  const marker = options[randomInt(1, options.length)];
  assert(marker);
  const select = open.form?.components[0];
  assert(select && 'component' in select && 'options' in select.component);
  const choice = select.component.options.find(o => o.label.includes(marker));
  assert(choice, 'Missing requested label');
  const fields = [[choice.value]];
  const pending = store.pendingApprovals()[0];
  if (codex) {
    assert.equal(pending, undefined);
    await rejection(press(adapter, open.modal, { actor: member, fields, message }));
  } else {
    assert(pending && pending.threadId === thread && pending.channel === post);
    assert.equal(storedApproval(pending).method, 'item/tool/requestUserInput');
    await rejection(press(adapter, choose, { actor: member, message }));
  }
  const click = press(adapter, open.modal, { actor, fields, message });
  await until(() => click.deferred && !chat.cards.get(message)?.includes(choose), 'question controls retired');
  await rejection(press(adapter, open.modal, { actor, fields, message }));
  const reply = await until(() => chat.completed().find(([id]) => id !== message), 'agent response');
  assert(reply[1].includes(marker) && options.every(o => o === marker || !reply[1].includes(o)), 'Agent missed chosen label');
  assert.equal(store.bindings().length, 1);
  assert.equal(store.inputs().length, codex ? 2 : 1);
  if (codex) {
    assert.equal(store.input(message)?.state, 'delivered');
    assert.equal(store.input(message)?.text, '[Discord: Tester; user ID: ' + actor + ']\n' + marker);
    assert.equal(store.db.query('SELECT * FROM discord_approval_decisions').get(), null);
  } else {
    assert(pending);
    assert.deepEqual(store.db.query('SELECT interaction,actor,action FROM discord_approval_decisions WHERE token=?').all(pending.token),
      [{ interaction: click.id, actor, action: 'answer' }]);
  }
  console.log(JSON.stringify({ harness, discord: 'simulated', tool, matched: true, route: codex ? 'chat' : 'callback',
    receipts: 1, actorDenied: true, replayDenied: true }));
}

await withSession('codex', true, picker);
await withSession('claude', true, picker);
