import { mock } from 'bun:test';
import assert from 'node:assert/strict';
import { nativeReply } from '../../src/forum-native.js';

// The SDK module mock lives only in this child process.
let stop: AbortController;
let mode: 'startup' | 'active' | 'late';
let closed = 0;
await mock.module('@anthropic-ai/claude-agent-sdk', () => ({
  query({ options }: { options: { tools: unknown; abortController: AbortController } }) {
    assert.deepEqual(options.tools, []);
    assert(!('systemPrompt' in options));
    const { signal } = options.abortController;
    assert(!signal.aborted);
    if (mode === 'startup') stop.abort(new Error('Lost lease'));
    return {
      close() { assert(signal.aborted); closed++; },
      async *[Symbol.asyncIterator]() {
        assert.notEqual(mode, 'startup');
        yield { type: 'system' };
        stop.abort(new Error('Lost lease'));
        assert(signal.aborted);
        if (mode === 'active') throw new Error('Query interrupted');
        yield { type: 'result', subtype: 'success', result: 'Stale' };
      }
    };
  }
}));

for (mode of ['startup','active','late'] as const) {
  stop = new AbortController();
  closed = 0;
  await assert.rejects(nativeReply('claude', 'Fixture', stop.signal), mode === 'active' ? /Query interrupted/ : /Lost lease/);
  assert.equal(closed, 1);
}
