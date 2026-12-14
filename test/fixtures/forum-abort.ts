import { mock } from 'bun:test';
import assert from 'node:assert/strict';
import { nativeReply } from '../../src/forum-native.js';

// The SDK module mock lives only in this child process.
const stop = new AbortController();
let aborted = false;
await mock.module('@anthropic-ai/claude-agent-sdk', () => ({
  async *query({ options }: { options: { tools: unknown; abortController: AbortController } }) {
    assert.deepEqual(options.tools, []);
    assert(!('systemPrompt' in options));
    assert(!options.abortController.signal.aborted);
    yield { type: 'system' };
    stop.abort(Error('Lost lease'));
    aborted = options.abortController.signal.aborted;
    throw Error('Query interrupted');
  }
}));

await assert.rejects(nativeReply('claude', 'Fixture', stop.signal), /Query interrupted/);
assert(aborted);
