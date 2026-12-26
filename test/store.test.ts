import { expect, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { storedApproval } from '../src/types.js';
import { Store } from '../src/store.js';
import { approvalDelivery } from '../src/approval-card.js';

test('channel lookup skips subagents and follows the root when its Discord channel moves', () => {
  const store = new Store(':memory:');
  try {
    const root = { threadId: 'primary', channelId: '10', parentThreadId: null, cwd: '/work',
      label: 'Project', initialTurnId: null, checkpoint: null };
    store.saveBinding({ ...root, threadId: 'child', parentThreadId: root.threadId });
    store.saveBinding({ ...root, threadId: 'neighbor', channelId: '11' });
    expect(store.byChannel('10')).toBeUndefined();
    store.saveBinding(root);
    expect(store.byChannel('10')).toEqual(root);
    store.replaceChannel('10', '20');
    expect(store.byChannel('10')).toBeUndefined();
    expect(store.byChannel('20')?.threadId).toBe('primary');
    expect(store.byChannel('11')?.threadId).toBe('neighbor');
    store.db.exec("UPDATE bindings SET channelId = '10' WHERE threadId = 'neighbor'");
    expect(store.byChannel('10')).toBeUndefined();
  } finally { store.close(); }
});

test('legacy text inputs migrate and pending image snapshots survive restart until confirmed consumption', () => {
  const dir = mkdtempSync(join(tmpdir(), 'discordex-inbound-migration-'));
  const path = join(dir, 'state.sqlite');
  const old = new Database(path);
  old.exec("CREATE TABLE inputs (id TEXT PRIMARY KEY, threadId TEXT NOT NULL, text TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'new', queueId TEXT); INSERT INTO inputs VALUES ('text', 't1', 'Hello', 'delivered', NULL)");
  old.exec(`CREATE TABLE outbox (key TEXT PRIMARY KEY, channel TEXT NOT NULL, payload TEXT NOT NULL, message TEXT,
    pending INTEGER DEFAULT 1, attempts INTEGER DEFAULT 0, nextAttempt INTEGER DEFAULT 0, revision INTEGER DEFAULT 1);
    INSERT INTO outbox (key, channel, payload, message, pending) VALUES
    ('input-media-retry:text', 'thread', '{"card":{"title":"Media delayed"}}', 'existing-card', 0),
    ('input-media-retry:missing', 'thread', '{"card":{"title":"Media delayed"}}', 'pending-card', 0)`);
  old.close();
  let store = new Store(path);
  const images = [{ type: 'image' as const, url: 'data:image/png;base64,c25hcHNob3Q=' }];
  try {
    expect(store.inputs()[0]!.images).toBe('[]');
    expect(store.outgoing()).toHaveLength(1);
    expect(store.outgoing()[0]!).toMatchObject({ message: 'existing-card', revision: 2 });
    expect(store.outgoing()[0]!.payload).toContain('Message received');
    store.addInput('image', 't1', 'Image', images);
    store.inputState('image', 'queued', 'q1');
    store.close(); store = new Store(path);
    expect(JSON.parse(store.inputs()[1]!.images)).toEqual(images);
    expect(store.inputs()[1]!.queueId).toBe('q1');
    expect(store.addInput('image', 't1', 'Changed', [])).toBe(false);
    expect(JSON.parse(store.inputs()[1]!.images)).toEqual(images);
    store.inputState('image', 'delivered');
    expect(store.inputs()[1]!.images).toBe('[]'); expect(store.hasInput('image')).toBe(true);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('existing databases retain delivery state when deletion recovery is enabled', () => {
  const dir = mkdtempSync(join(tmpdir(), 'discordex-store-upgrade-'));
  const path = join(dir, 'state.sqlite');
  const legacy = new Database(path);
  legacy.exec(`CREATE TABLE outbox (key TEXT PRIMARY KEY, channel TEXT NOT NULL, payload TEXT NOT NULL,
    message TEXT, pending INTEGER NOT NULL DEFAULT 1, attempts INTEGER NOT NULL DEFAULT 0,
    nextAttempt INTEGER NOT NULL DEFAULT 0, revision INTEGER NOT NULL DEFAULT 1);
    INSERT INTO outbox (key, channel, payload, message, attempts, revision)
    VALUES ('reply', 'channel', '{"content":"latest"}', 'original-message', 3, 7),
      ('unconfirmed', 'other-channel', '{"content":"new"}', NULL, 0, 5);`);
  legacy.close();
  let store: Store | undefined;
  try {
    store = new Store(path);
    const old = store.outgoing()[0]!;
    const unconfirmed = store.outgoing()[1]!;
    expect(store.beginSend(unconfirmed)).toBe(1);
    expect(old).toMatchObject({ message: 'original-message', attempts: 3, revision: 7, generation: 0 });
    store.recreateMessage(old);
    store.delivered(old, 'stale-ack'); store.retry(old);
    expect(store.outgoing()[0]).toMatchObject({ message: null, attempts: 0, generation: 1 });
    store.close(); store = new Store(path);
    const replacement = store.outgoing()[0]!;
    expect(replacement).toMatchObject({ message: null, generation: 1, payload: '{"content":"latest"}' });
    expect(store.beginSend(replacement)).toBe(replacement.revision);
    store.replaceChannel('other-channel', 'replacement-channel');
    const moved = store.outgoing()[1]!;
    expect(store.beginSend(moved)).toBe(moved.revision);
  } finally { store?.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('late steering confirmations never create another message after the original reply or thread is deleted', () => {
  const store = new Store(':memory:');
  const binding = { threadId: 'session', channelId: 'thread', cwd: '/work', label: 'Project', parentThreadId: null, checkpoint: null, initialTurnId: null };
  try {
    store.saveBinding(binding);
    for (const id of ['deleted-reply', 'deleted-thread', 'late']) {
      expect(store.beginSteer(id, binding, 'turn', `reply-${id}`)).toBe(true);
    }
    store.confirmSteer('deleted-reply', binding, 'turn');
    const receipt = store.outgoing()[0]!;
    store.recreateMessage(receipt);
    store.delivered(receipt, 'deleted-response');
    expect(store.messageId(receipt.key)).toBeNull();
    expect(store.steerStatus('deleted-reply')).toBe('Accepted');
    expect(store.outgoing()).toEqual([]);
    store.confirmSteer('deleted-thread', binding, 'turn');
    expect(store.outgoing()[0]?.message).toBe('reply-deleted-thread');
    expect(store.steerStatus('late')).toBe('Unconfirmed');
    store.replaceChannel('thread', 'replacement');
    store.confirmSteer('late', store.binding('session')!, 'turn');
    expect(store.outgoing()).toEqual([]);
    expect(store.steerStatus('late')).toBe('Accepted');
    expect(store.beginSteer('late', binding, 'turn', 'another-response')).toBe(false);
  } finally { store.close(); }
});

test('pending steering records from private commands complete their promised public delivery exactly once', () => {
  const store = new Store(':memory:');
  const binding = { threadId: 'session', channelId: 'thread', cwd: '/work', label: 'Project', parentThreadId: null, checkpoint: null, initialTurnId: null };
  const legacy = { content: 'Original instruction', card: { title: 'Steering instruction' } };
  try {
    store.db.query('INSERT INTO pending_steers (id,threadId,turnId,payload) VALUES (?,?,?,?)').run('legacy', 'session', 'turn', JSON.stringify(legacy));
    store.confirmSteer('legacy', binding, 'turn');
    store.confirmSteer('legacy', binding, 'turn');
    expect(store.outgoing().map(row => [row.key, row.message, JSON.parse(row.payload)])).toEqual([['steer:legacy', null, legacy]]);
    expect(store.steerStatus('legacy')).toBe('Accepted');
  } finally { store.close(); }
});

test('open approvals are scoped by session and by turn within that session', () => {
  const store = new Store(':memory:');
  try {
    const ask = (id: number, threadId: string, turnId?: string) =>
      store.addApproval('epoch', { id, method: 'harness/permission', params: { threadId, turnId } }, 'shared-channel').token;
    const first = ask(1, 'a', 'same');
    const foreign = ask(2, 'b', 'same');
    const otherTurn = ask(3, 'a', 'other');
    const sessionOnly = ask(4, 'a');
    store.approvalState(first, 'submitted');
    store.approvalState(foreign, 'submitted');
    store.approvalState(foreign, 'uncertain');
    store.approvalState(ask(5, 'a', 'same'), 'resolved');
    expect(store.pendingApprovalTokens('a', 'same')).toEqual([first]);
    expect(store.pendingApprovalTokens('b', 'same')).toEqual([foreign]);
    expect(store.pendingApprovals('a').map(a => a.token)).toEqual([first, otherTurn, sessionOnly]);
    expect(store.pendingApprovals().map(a => a.token)).toEqual([first, foreign, otherTurn, sessionOnly]);
  } finally { store.close(); }
});

test('one Discord interaction can submit only one approval, and a failed audit write rolls the transition back', () => {
  const store = new Store(':memory:');
  const add = (id: number) => store.addApproval('epoch', { id, method: 'approval', params: { threadId: 'thread' } }, 'channel').token;
  const click = { interaction: 'first-click', actor: 'user', action: 'decline' };
  try {
    const first = add(1); const second = add(2);
    expect(store.approvalState(first, 'submitted', click)).toBe(true);
    expect(store.approvalState(second, 'submitted', click)).toBe(false);
    store.db.exec("CREATE TRIGGER fail_audit BEFORE INSERT ON discord_approval_decisions BEGIN SELECT RAISE(ABORT, 'audit failed'); END;");
    expect(() => store.approvalState(second, 'submitted', { ...click, interaction: 'new-click' })).toThrow('audit failed');
    expect(store.approval(second)?.state).toBe('pending');
    expect(store.db.query('SELECT token FROM discord_approval_decisions').all()).toEqual([{ token: first }]);
  } finally { store.close(); }
});

test('replaying a delivered approval preserves wire extensions and its exact private review snapshot', () => {
  const store = new Store(':memory:');
  try {
    const packet = { params: { threadId: 't', command: 'ls', extension: [0] }, extension: true,
      method: 'item/commandExecution/requestApproval', id: 0 };
    const a = store.addApproval('epoch', packet, 'channel');
    store.enqueue('approval:' + a.token, 'channel', approvalDelivery(a));
    store.delivered(store.outgoing()[0]!, 'message', { token: a.token, state: 'ready' });
    expect(store.updateApprovalPacket(a.token, storedApproval(a))).toBe(false);
    expect(store.addApproval('epoch', packet, 'channel')).toMatchObject({
      token: a.token, packet: JSON.stringify(packet), reviewDelivery: 'ready',
    });
    expect(store.addApproval('epoch', { ...packet, id: '0' }, 'channel').token).not.toBe(a.token);
  } finally { store.close(); }
});

test('review receipts, failures and retries cannot overwrite a newer review or replacement channel', () => {
  const store = new Store(':memory:');
  try {
    const packet = { id: 1, method: 'item/commandExecution/requestApproval', params: { threadId: 't', command: 'git status' } };
    const a = store.addApproval('epoch', packet, 'channel');
    const key = `approval:${a.token}`;
    store.enqueue(key, 'channel', approvalDelivery(a));
    const old = store.outgoing()[0]!;
    store.updateApprovalPacket(a.token, { ...packet, params: { ...packet.params, cwd: '/work' } });
    store.revise(key, approvalDelivery(store.approval(a.token)!));
    store.delivered(old, 'message', { token: a.token, state: 'ready' });
    store.retry(old);
    expect(store.blockDelivery(old, 'stale failure')).toBe(false);
    expect(store.approval(a.token)!.reviewDelivery).toBe('pending');
    const current = store.outgoing()[0]!;
    expect(current.message).toBe('message');
    store.delivered(current, 'message', { token: a.token, state: 'ready' });
    expect(store.approval(a.token)!.reviewDelivery).toBe('ready');
    store.replaceChannel('channel', 'replacement');
    store.delivered(current, 'old-channel-message', { token: a.token, state: 'ready' });
    expect(store.approval(a.token)).toMatchObject({ channel: 'replacement', reviewDelivery: 'pending' });
    const replacement = store.outgoing()[0]!;
    store.recreateMessage(replacement);
    store.delivered(replacement, 'deleted-message', { token: a.token, state: 'ready' });
    expect(store.approval(a.token)!.reviewDelivery).toBe('pending');
  } finally { store.close(); }
});

test('a visible progress card can wait for its next edit while failed deliveries retain channel order', () => {
  const store = new Store(':memory:');
  let now = Date.now();
  const clock = spyOn(Date, 'now').mockImplementation(() => now);
  try {
    const binding = { threadId: 't', channelId: 'c', parentThreadId: null, label: 'Worker', cwd: '/work', checkpoint: null, initialTurnId: null };
    const state = { turn: { id: 'run', status: 'inProgress' as const }, completedItemIds: [], lastItemId: null };
    store.publishTurn(binding, state, { content: 'Started' });
    store.enqueue('approval:copy', 'c', { content: 'Review the copy' });
    store.enqueue('reply', 'c', { content: 'Next message' });
    store.retry(store.outgoing()[0]!);
    expect(store.outgoing()).toEqual([]);
    now += 60_000;
    store.delivered(store.outgoing()[0]!, 'progress-message');
    store.publishTurn(binding, state, { content: 'Working' });
    expect(store.outgoing().map(row => row.key)).toEqual(['approval:copy']);
    now += 60_000;
    const edit = store.outgoing()[0]!;
    expect(edit.message).toBe('progress-message');
    store.retry(edit);
    expect(store.outgoing()).toEqual([]);
  } finally { clock.mockRestore(); store.close(); }
});

test('quarantined output survives restart, preserves its payload and does not block later output', () => {
  const dir = mkdtempSync(join(tmpdir(), 'discordex-quarantine-'));
  const path = join(dir, 'state.sqlite');
  let store = new Store(path);
  try {
    store.enqueue('bad', 'channel', { content: 'Preserve this message' });
    store.enqueue('later', 'channel', { content: 'Approval' });
    store.blockDelivery(store.outgoing()[0]!, 'Invalid form body');
    store.close(); store = new Store(path);
    expect(store.outgoing().map(r => r.key)).toEqual(['later']);
    expect(store.blockedDeliveries()[0]!.payload).toContain('Preserve this message');
    store.revise('bad', { content: 'Corrected payload' });
    expect(store.blockedDeliveries()).toHaveLength(0);
    expect(store.outgoing()[0]!.payload).toContain('Corrected payload');
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('automatic attachment retries survive restart without blocking the channel or overwriting revised content', () => {
  const dir = mkdtempSync(join(tmpdir(), 'discordex-partial-'));
  const path = join(dir, 'state.sqlite');
  let store = new Store(path);
  try {
    store.enqueue('reply', 'channel', { content: 'Summary', file: { name: 'response.md', content: 'Full answer' } });
    const first = store.outgoing()[0]!;
    store.delivered(first, 'original-message', undefined, true);
    store.enqueue('later', 'channel', { content: 'Later approval' });
    store.close(); store = new Store(path);
    expect(store.outgoing().map(r => r.key)).toEqual(['later']);
    expect(store.db.query<{ pending: number; partial: number; attempts: number }, []>("SELECT pending, partial, attempts FROM outbox WHERE key = 'reply'").get())
      .toEqual({ pending: 1, partial: 1, attempts: 1 });
    store.db.query("UPDATE outbox SET nextAttempt = 0 WHERE key = 'reply'").run();
    const retry = store.outgoing()[0]!;
    expect(retry.message).toBe('original-message');
    expect(retry.payload).toContain('Full answer');
    store.revise('reply', { content: 'New reply' });
    store.delivered(retry, 'original-message', undefined, true);
    const newest = store.outgoing()[0]!;
    expect(newest).toMatchObject({ partial: 0, attempts: 0, payload: '{"content":"New reply"}' });
    store.delivered(newest, 'original-message');
    expect(store.outgoing().map(r => r.key)).toEqual(['later']);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});
