import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { MessageFlags } from 'discord.js';
import { storedApproval } from '../../src/types.js';
import { owner, other as post } from '../../test/fixtures/forum.js';
import { buttonId, member, press, privateMode } from '../../test/fixtures/forum-session.js';
import { until, withSession, type Session } from './forum-bridge.js';

async function rejected(click: ReturnType<typeof press>, reason: string) {
  const reply = await until(() => click.messages[0], reason);
  assert(reply.flags && (reply.flags & MessageFlags.Ephemeral));
  assert(JSON.stringify(reply).includes(reason));
}

function verifyCommand(request: ReturnType<typeof storedApproval>, session: Session, command: string) {
  const { method, params } = request;
  assert.equal(params.threadId, session.thread);
  if (session.harness === 'claude') {
    assert.equal(method, 'harness/permission');
    assert.equal(params.request?.tool, 'Bash');
    const input = JSON.parse(params.request!.preview);
    assert.equal(input.command, command);
    assert(!input.run_in_background && !input.dangerouslyDisableSandbox);
    return;
  }
  assert.equal(method, 'item/commandExecution/requestApproval');
  assert.equal(params.cwd, session.work);
  assert(!params.additionalPermissions && !params.networkApprovalContext);
  const wrappers = ['', '/bin/bash', '/usr/bin/bash', '/bin/zsh', '/bin/sh'];
  assert(wrappers.some(shell => params.command === (shell ? shell + " -lc '" + command + "'" : command)), 'Unexpected command');
}

async function attempt(session: Session, action: 'accept' | 'decline' | 'cancel') {
  const { adapter, store, chat, work } = session;
  const marker = join(work, action + '.txt');
  assert.match(marker, /^\/[a-zA-Z0-9_./-]+$/);
  const command = 'touch ' + marker;
  const previous = chat.completed().length;
  const message = chat.say('Request one-time approval to run this exact shell command in the current directory. ' +
    'Use only this command. On denial or failure, stop without retrying. Reply "done" or "denied".\n' + command);
  const pending = await until(() => {
    assert(!existsSync(marker), 'A command ran without approval');
    assert.equal(chat.completed().length, previous, 'The turn ended without a permission request');
    const prompt = store.pendingApprovals()[0];
    return prompt?.reviewDelivery === 'ready' ? prompt : undefined;
  }, 'a delivered request');
  assert.equal(store.input(message)?.state, 'delivered');
  assert.equal(pending.channel, post);
  verifyCommand(storedApproval(pending), session, command);
  const [id, card] = [...chat.cards].find(([, body]) => body.includes(pending.token))!;
  assert(card.includes(command) && card.includes('Working directory') && card.includes('Approval needed'));
  const approve = buttonId(card, 'Approve once');
  const refuse = buttonId(card, session.harness === 'codex' ? 'Cancel turn' : 'Decline');
  await rejected(press(adapter, approve, { actor: member }), 'not configured as an approver');
  await rejected(press(adapter, approve, { channel: 'parent' }), 'no longer active');
  assert.equal(store.approval(pending.token)?.state, 'pending');
  assert(!existsSync(marker));
  const report = await privateMode(adapter, owner);
  assert(report.body.includes(session.harness === 'claude' ? 'Last known mode' : 'on-request'), 'Expected current approval settings during a tool request');
  assert.equal(store.approval(pending.token)?.state, 'pending');
  assert.equal(store.pendingApprovals().length, 1);
  assert.equal(chat.cards.get(id), card);
  assert(!existsSync(marker));
  const control = action === 'accept' ? approve : refuse;
  const chosen = press(adapter, control);
  await until(() => chosen.deferred && store.approval(pending.token)?.state !== 'pending', 'a decision receipt');
  await rejected(press(adapter, control, { id: chosen.id }), 'no longer active');
  await rejected(press(adapter, action === 'accept' ? refuse : approve), 'no longer active');
  await until(() => action === 'cancel' ? [...chat.cards.values()].some(body => body.includes(' · Interrupted'))
    : chat.completed().length === previous + 1, 'end of turn after the decision');
  await until(() => !chat.cards.get(id)?.includes('custom_id'), 'buttons removed');
  assert(chat.cards.get(id)?.includes('Prompt resolved') || chat.cards.get(id)?.includes('Response submitted'));
  assert.equal(existsSync(marker), action === 'accept');
  assert.deepEqual(store.db.query('SELECT interaction, actor, action FROM discord_approval_decisions WHERE token=?').all(pending.token),
    [{ interaction: chosen.id, actor: owner, action }]);
}

async function approvals(session: Session) {
  await attempt(session, 'accept');
  const refused = session.harness === 'codex' ? 'cancel' : 'decline';
  await attempt(session, refused);
  assert.equal(session.store.bindings().length, 1);
  assert.equal(session.store.inputs().length, 2);
  assert.equal(session.store.pendingApprovals().length, 0);
  console.log(JSON.stringify({ harness: session.harness, discord: 'simulated', approval: 'scripted', approvedMarker: true, refusedMarker: false,
    refused, receipts: 2, wrongActor: 'refused', wrongChannel: 'refused', replay: 'refused', stale: 'refused' }));
}

await withSession('codex', true, approvals);
await withSession('claude', true, approvals);
