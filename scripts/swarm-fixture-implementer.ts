import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { CodexClient } from '../src/codex.js';
import { candidateFile } from '../src/swarm-provider.js';
import type { JsonObject, RequestId, Thread, Turn } from '../src/types.js';

export class FixtureImplementer extends CodexClient {
  readonly fixtureThread: string;
  readonly fixtureRequest = 'fixture-' + randomUUID();
  readonly command = 'cp -- ../../fixture-receipt.txt receipt.txt';
  private thread?: Thread;
  private turn?: Turn;
  private launchId?: string;

  constructor(socket: string, private readonly workers: string, private readonly completedReceipt?: string) {
    super(socket);
    if (completedReceipt && existsSync(completedReceipt)) {
      const saved = JSON.parse(readFileSync(completedReceipt, 'utf8')) as {thread: Thread; turn: Turn};
      assert(saved.thread.id.startsWith('fixture-') && saved.turn.status === 'completed');
      assert.equal(dirname(realpathSync(saved.thread.cwd)), realpathSync(workers));
      this.thread = saved.thread;
      this.turn = saved.turn;
    }
    this.fixtureThread = this.thread?.id ?? 'fixture-' + randomUUID();
  }

  override async request<T>(method: string, params: JsonObject = {}): Promise<T> {
    if (method === 'thread/start' && !this.thread) return this.startThread(params) as T;
    if (params.threadId !== this.fixtureThread) return super.request<T>(method, params);
    return this.answer(method, params) as T;
  }

  private startThread(params: JsonObject): object {
    assert(typeof params.cwd === 'string' && (params.threadSource == null || typeof params.threadSource === 'string'));
    const cwd = realpathSync(params.cwd);
    assert.equal(dirname(cwd), realpathSync(this.workers));
    this.thread = { id: this.fixtureThread, cwd, threadSource: params.threadSource, ephemeral: false, status: { type: 'idle' } };
    return { thread: this.thread, cwd, runtimeWorkspaceRoots: [cwd], activePermissionProfile: { id: params.permissions },
      approvalPolicy: 'on-request', approvalsReviewer: 'user' };
  }

  private answer(method: string, params: JsonObject): object {
    assert(this.thread);
    switch (method) {
      case 'thread/read':
      case 'thread/resume': return { thread: this.thread };
      case 'thread/goal/get': return { goal: null };
      case 'thread/turns/list': return { data: this.turn ? [structuredClone(this.turn)] : [], nextCursor: null };
      case 'turn/start': {
        assert(!this.turn);
        assert.equal(params.clientUserMessageId, basename(this.thread.cwd));
        this.launchId = params.clientUserMessageId;
        this.turn = { id: 'fixture-' + randomUUID(), status: 'inProgress', items: [{ id: 'input', type: 'userMessage', clientId: this.launchId }] };
        this.emit('serverRequest', { id: this.fixtureRequest, method: 'item/commandExecution/requestApproval', params: {
          threadId: this.fixtureThread, turnId: this.turn.id, itemId: 'receipt-copy', cwd: this.thread.cwd,
          command: this.command, availableDecisions: ['accept', 'decline'] } });
        return { turn: structuredClone(this.turn) };
      }
      case 'turn/interrupt':
        assert(this.turn && params.turnId === this.turn.id);
        this.turn.status = 'interrupted';
        this.emit('notification', { method: 'turn/completed', params: { threadId: this.fixtureThread, turn: this.turn } });
        return {};
      default: throw new Error('Unexpected fixture method ' + method);
    }
  }

  override async respond(id: RequestId, result: unknown): Promise<void> {
    assert.equal(id, this.fixtureRequest, 'Only the synthetic receipt request can receive a scripted decision');
    assert.deepEqual(result, { decision: 'accept' });
    assert(this.turn?.status === 'inProgress' && this.launchId && this.thread);
    const { cwd } = this.thread;
    const target = join(cwd, 'receipt.txt');
    assert.equal(readFileSync(target, 'utf8'), 'Pending\n');
    copyFileSync(join(dirname(this.workers), 'fixture-receipt.txt'), target);
    const patch = execFileSync('git', ['-C', cwd, 'diff', '--no-ext-diff', '--binary', 'HEAD', '--', 'receipt.txt']);
    assert(patch.length > 0);
    writeFileSync(join(cwd, candidateFile(this.launchId)), patch, { flag: 'wx' });
    const item = { id: 'receipt-copy', type: 'commandExecution', command: this.command, cwd, status: 'completed', exitCode: 0 };
    this.turn.items!.push(item, { id: 'summary', type: 'agentMessage', phase: 'final_answer',
      text: JSON.stringify({ status: 'completed', summary: 'The scripted fixture approval released the receipt copy.' }) });
    this.turn.status = 'completed';
    if (this.completedReceipt)
      {writeFileSync(this.completedReceipt, JSON.stringify({thread: this.thread, turn: this.turn}), {flag: 'wx', mode: 0o600});}
    const ids = { threadId: this.fixtureThread, turnId: this.turn.id };
    this.emit('notification', { method: 'item/completed', params: { ...ids, item } });
    this.emit('notification', { method: 'serverRequest/resolved', params: { ...ids, requestId: id } });
    this.emit('notification', { method: 'turn/completed', params: { ...ids, turn: structuredClone(this.turn) } });
  }
}
